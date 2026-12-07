/**
 * k9o-linear: BFF handler for the Console iframe: `GET /sync/status?installationId=`.
 *
 * The handler calls no Linear API and touches no credential. It reads rows of the extension's own `linear_events`
 * ledger and answers in the shape the Console page reads (`SyncStateData`). The response is built field by field from an
 * allowlist: the organization id the page passed, epoch-second times, event-type names and counts. No payload, token,
 * cursor or person is ever copied out of a row. Query strings are never logged.
 *
 * Counts are approximate by construction: `tables.query` has no count and returns at most 1000 rows, so the ledger is
 * read once, up to `COUNT_CAP` rows. The response carries `count_cap` and `approximate` (true when that read reached the
 * cap), so a reader knows the counts then mean "at least".
 *
 * The outage catch-up's rows (`delivery_id` `catch-up:state`, and the run rows whose event type is `CatchUp`) are
 * bookkeeping, not events, and are not counted. The state row is read only for two times: when the last sweep finished
 * (`last_sync_completed_at`, the time the state row was last saved, when no sweep is mid-way) or started
 * (`last_sync_started_at`, the open sweep's start). `last_cursor` is always empty and `backfill_status` absent: nothing in
 * this extension runs or records a backfill, and a cursor is not shown.
 *
 * A fresh install with no rows answers 200 with no resources, never 404.
 */
import type { BffHandler, BffNamespace } from "@k9o/extension-runtime";
import { createExtensionClient } from "@k9o/extension-runtime";
import type { IngestTables } from "./ingest.ts";
import { STATE_ID } from "./catchup.ts";

export const STATUS_PATH = "/sync/status";

const EVENTS = "linear_events";
/** The ledger is never read past this many rows in one request. */
export const COUNT_CAP = 1000;
/** Event type of the catch-up's own bookkeeping rows. */
const CATCH_UP_TYPE = "CatchUp";

function reply(status: number, code: string, message: string) {
  return { status, body: { code, message } };
}

function firstQuery(v: string | string[] | undefined): string {
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === "string" ? s.trim() : "";
}

/** Epoch seconds (what the page's `_fmtEpoch` expects) from a timestamp string or Date, else undefined. */
function epochSec(v: unknown): number | undefined {
  if (typeof v !== "string" && !(v instanceof Date)) return undefined;
  const ms = Date.parse(String(v instanceof Date ? v.toISOString() : v));
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : undefined;
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

export type PerResource = { resource_type: string; last_cursor: string; events_consumed: number; last_event_at?: number };

/** The two catch-up times the page shows, from the state row: nothing else of the row is read. */
export function catchUpTimes(row: Record<string, unknown> | undefined, installationId: string): { last_sync_started_at?: number; last_sync_completed_at?: number } {
  if (row === undefined || row["delivery_id"] !== STATE_ID) return {};
  let p = row["payload"];
  if (typeof p === "string") {
    try { p = JSON.parse(p); } catch { return {}; }
  }
  if (!isObj(p)) return {};
  const org = p["organizationId"];
  if (typeof org === "string" && org !== "" && org !== installationId) return {};
  const sweep = p["sweep"];
  const saved = epochSec(row["received_at"]);
  const out: { last_sync_started_at?: number; last_sync_completed_at?: number } = {};
  if (isObj(sweep)) {
    const started = epochSec(sweep["started_at"]);
    if (started !== undefined) out.last_sync_started_at = started;
  } else if (typeof p["watermark"] === "string" && saved !== undefined) {
    out.last_sync_completed_at = saved;
  }
  return out;
}

/** Groups ledger rows by event type, skipping the catch-up's bookkeeping rows. */
export function perResource(rows: Array<Record<string, unknown>>, installationId: string): PerResource[] {
  const byType = new Map<string, { n: number; last?: number }>();
  for (const r of rows) {
    if (r["organization_id"] !== installationId) continue;
    if (r["delivery_id"] === STATE_ID || r["event_type"] === CATCH_UP_TYPE) continue;
    const t = r["event_type"];
    if (typeof t !== "string" || t === "") continue;
    const e = byType.get(t) ?? { n: 0 };
    e.n += 1;
    const at = epochSec(r["received_at"]);
    if (at !== undefined && (e.last === undefined || at > e.last)) e.last = at;
    byType.set(t, e);
  }
  return [...byType.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([resource_type, e]) => {
      const o: PerResource = { resource_type, last_cursor: "", events_consumed: e.n };
      if (e.last !== undefined) o.last_event_at = e.last;
      return o;
    });
}

export type BffDeps = {
  /** Builds the tables client for one dispatch from its `ctx.client`. */
  tablesFor: (ctx: Parameters<BffHandler>[1]) => IngestTables;
};

export function makeBffHandlers(deps: BffDeps): { status: BffHandler } {
  const status: BffHandler = async (req, ctx) => {
    const id = firstQuery(req.query["installationId"]);
    if (id === "") return reply(400, "invalid_request", "installationId is required.");
    const tables = deps.tablesFor(ctx);
    const { rows } = await tables.query(EVENTS, { organization_id: id }, { limit: COUNT_CAP });
    const state = await tables.query(EVENTS, { delivery_id: STATE_ID }, { limit: 1 });
    const stateRow = state.rows.find((r) => r["delivery_id"] === STATE_ID);
    return {
      status: 200,
      body: {
        installation_id: id,
        account_id: id,
        ...catchUpTimes(stateRow, id),
        per_resource: perResource(rows, id),
        count_cap: COUNT_CAP,
        approximate: rows.length >= COUNT_CAP,
      },
    };
  };
  return { status };
}

/** Registers the Console BFF handlers. The paths are exactly the manifest's declared operator endpoints. */
export function registerBff(bff: BffNamespace, extensionSlug: string): void {
  const { status } = makeBffHandlers({
    tablesFor: (ctx) =>
      createExtensionClient({
        context: { ...ctx.client, extensionSlug: ctx.client.extensionSlug ?? extensionSlug },
      }).tables,
  });
  bff.handle(STATUS_PATH, status);
}
