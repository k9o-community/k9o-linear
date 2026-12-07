/**
 * Daily ledger purge: deletes `linear_events` rows whose `received_at` is older than the retention window. It is
 * housekeeping on the event ledger (ids and types only), not a personal-data control.
 *
 * Retention. The window is the install setting `retention_days` (integer, default 90, 7 to 365, protected), declared in the
 * manifest and READ through an injected `ConfigReader` (function/main.ts reads the install's own config route). The extension
 * never writes it: nothing in src/ calls a settings write. The declared default of 90 days applies only when the read
 * succeeded and the operator never set a value. When the read fails (the reader yields RETENTION_UNREADABLE, or throws) or
 * the value is not an integer from 7 to 365 (a string, a float, out of range), the run SKIPS: it deletes nothing, reads
 * no ledger row and answers 200 with status "skipped" and the single reason `retention_unavailable` (unreadable and invalid are not told apart).
 * It never falls back to 90 and never throws.
 *
 * Never deleted: the `catch-up:state` row (a purged cursor would make the next sweep lose its mark while the catch-up
 * is dormant), the newest catch-up run row, and any row whose `received_at` is missing or not a date.
 *
 * Bounded: a run reads at most PURGE_PAGE rows per batch and runs at most MAX_BATCHES batches. The response reports
 * whether rows older than the cutoff remain; the next daily run resumes. Fail safe: if a query or the delete errors, or
 * the delete call does not exist, the run stops, deletes nothing further and returns the error.
 */
import { STATE_ID } from "./catchup.ts";
import { LinearErrorCode } from "./errors.ts";
import { RETENTION_UNREADABLE } from "./settings.ts";

export const PURGE_PATH = "/schedules/ledger-purge";
export const PURGE_SCHEDULE_NAME = "linear-ledger-purge";
export const RETENTION_KEY = "ledger_retention_days";
export const DEFAULT_RETENTION_DAYS = 90;
export const MIN_RETENTION_DAYS = 7;
export const MAX_RETENTION_DAYS = 365;
export const PURGE_PAGE = 1000;
export const MAX_BATCHES = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Returns the stored value of `ledger_retention_days` for this dispatch, or undefined when none is available. Read only. */
export type ConfigReader<Ctx> = (ctx: Ctx) => Promise<unknown>;

type Cond = { field: string; op: "lt" | "neq" | "in"; value: unknown };
/** The slice of `k9o.tables` the purge uses (structural, so tests inject a fake). `delete` is optional so its absence fails safe. */
export type PurgeTables = {
  query(
    tableName: string,
    filter: Cond[] | Record<string, unknown>,
    opts?: { limit?: number; order?: Array<{ field: string; dir: "asc" | "desc" }> },
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
  delete?: (tableName: string, filter: Cond[]) => Promise<{ rowCount: number }>;
};

export { RETENTION_UNREADABLE };

export type RetentionSource = "default" | "configured";
export type SkipReason = "retention_unavailable";
export type Retention = { days: number; source: RetentionSource } | { skip: SkipReason };

export function resolveRetention(raw: unknown): Retention {
  if (raw === RETENTION_UNREADABLE) return { skip: "retention_unavailable" };
  if (raw === undefined || raw === null) return { days: DEFAULT_RETENTION_DAYS, source: "default" };
  if (typeof raw === "number" && Number.isInteger(raw) && raw >= MIN_RETENTION_DAYS && raw <= MAX_RETENTION_DAYS) {
    return { days: raw, source: "configured" };
  }
  return { skip: "retention_unavailable" };
}

export type PurgeResult =
  | { status: "skipped"; reason: SkipReason; message: string; deleted: 0 }
  | { status: "complete" | "partial"; retention_days: number; retention_source: RetentionSource; cutoff: string; deleted: number; batches: number; remaining: boolean }
  | { status: "failed"; code: string; message: string; retention_days: number; retention_source: RetentionSource; cutoff: string; deleted: number; batches: number };

const msOf = (v: unknown): number =>
  v instanceof Date ? v.getTime() : typeof v === "string" ? Date.parse(v) : Number.NaN;

export async function runLedgerPurge(deps: { tables: PurgeTables; retentionRaw?: unknown; nowMs?: number }): Promise<PurgeResult> {
  const retention = resolveRetention(deps.retentionRaw);
  if ("skip" in retention) {
    return {
      status: "skipped",
      reason: retention.skip,
      message: `The Event ledger retention setting could not be read or is not a whole number from ${MIN_RETENTION_DAYS} to ${MAX_RETENTION_DAYS}; nothing was deleted.`,
      deleted: 0,
    };
  }
  const nowMs = deps.nowMs ?? Date.now();
  const cutoffMs = nowMs - retention.days * DAY_MS;
  const cutoff = new Date(cutoffMs).toISOString();
  const base = { retention_days: retention.days, retention_source: retention.source, cutoff };
  let deleted = 0;
  let batches = 0;
  const fail = (message: string): PurgeResult => ({ status: "failed", code: LinearErrorCode.LEDGER_PURGE_FAILED, message, ...base, deleted, batches });

  const { tables } = deps;
  if (typeof tables.delete !== "function") return fail("The tables delete call is not available; nothing was deleted.");

  try {
    // The newest catch-up run row stays, so the last run's outcome is always readable.
    const newest = await tables.query("linear_events", { event_type: "CatchUp", action: "run" }, { limit: 1, order: [{ field: "received_at", dir: "desc" }] });
    const keepRunId = typeof newest.rows[0]?.["delivery_id"] === "string" ? (newest.rows[0]["delivery_id"] as string) : null;
    const eligible = (): Cond[] => [
      { field: "received_at", op: "lt", value: cutoff },
      { field: "delivery_id", op: "neq", value: STATE_ID },
      ...(keepRunId !== null ? [{ field: "delivery_id", op: "neq" as const, value: keepRunId }] : []),
    ];
    const pick = (rows: Array<Record<string, unknown>>): string[] =>
      rows
        .filter((r) => typeof r["delivery_id"] === "string" && r["delivery_id"] !== STATE_ID && r["delivery_id"] !== keepRunId)
        .filter((r) => {
          const t = msOf(r["received_at"]);
          return Number.isFinite(t) && t < cutoffMs;
        })
        .map((r) => r["delivery_id"] as string);

    let more = true;
    while (batches < MAX_BATCHES && more) {
      const page = await tables.query("linear_events", eligible(), { limit: PURGE_PAGE, order: [{ field: "received_at", dir: "asc" }] });
      more = page.rows.length >= PURGE_PAGE;
      const ids = pick(page.rows);
      if (ids.length === 0) { more = false; break; }
      // The delete repeats the cutoff and the protected ids, so a row that changed since the read is still never removed.
      const res = await tables.delete("linear_events", [...eligible(), { field: "delivery_id", op: "in", value: ids }]);
      deleted += res.rowCount;
      batches += 1;
    }
    let remaining = false;
    if (more) {
      const probe = await tables.query("linear_events", eligible(), { limit: 1, order: [{ field: "received_at", dir: "asc" }] });
      remaining = pick(probe.rows).length > 0;
    }
    return { status: remaining ? "partial" : "complete", ...base, deleted, batches, remaining };
  } catch (err) {
    return fail(`The ledger purge stopped: ${err instanceof Error ? err.message : "unknown error"}`);
  }
}

type HandlerReq = { caller?: { kind: string } | undefined };

/** POST /schedules/ledger-purge: scheduler only; any other caller gets the 404 an undeclared path gets. */
export function makeLedgerPurgeHandler<Ctx>(deps: {
  tablesFor: (ctx: Ctx) => PurgeTables;
  configFor: ConfigReader<Ctx>;
  nowMs?: () => number;
}): (req: HandlerReq, ctx: Ctx) => Promise<{ status: number; body: unknown }> {
  return async (req, ctx) => {
    if (req.caller?.kind !== "schedule") return { status: 404, body: { code: "not_found", message: "No such route." } };
    let raw: unknown;
    try { raw = await deps.configFor(ctx); } catch { raw = RETENTION_UNREADABLE; }
    const r = await runLedgerPurge({ tables: deps.tablesFor(ctx), retentionRaw: raw, ...(deps.nowMs !== undefined ? { nowMs: deps.nowMs() } : {}) });
    if (r.status === "failed") {
      return { status: 502, body: { code: r.code, message: r.message, details: { retention_days: r.retention_days, retention_source: r.retention_source, cutoff: r.cutoff, deleted: r.deleted, batches: r.batches } } };
    }
    return { status: 200, body: r };
  };
}
