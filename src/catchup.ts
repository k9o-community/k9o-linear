/**
 * Outage catch-up — fetches the Linear changes the webhook path missed and writes them through the same ledger and
 * dedupe path as a webhook (`applyNormalisedEvent`: entity upserts first, the ledger row last, ids and types only).
 *
 * It only reads Linear. Every document sent is a GraphQL `query`; `assertQueryOnly` refuses anything else before the
 * sender is called. The Linear call goes through an injected `CatchUpSender`; production builds it per dispatch from the
 * platform's `credentials.send` (`credentialsCatchUpSender`), which posts to the fixed https://api.linear.app/graphql with
 * the install's connected Linear credential. With no sender, or when the platform refuses the send because Linear is not
 * connected for the install (`K9O_CREDENTIAL_ROLE_UNBOUND`, or `K9O_UPSTREAM_UNAVAILABLE` with an install-credential reason), the run refuses with
 * LINEAR_CREDENTIAL_PATH_UNAVAILABLE and writes no run row.
 *
 * Cursor. A completed sweep stores a high-water mark in Linear's own clock (the largest `updatedAt` it saw) and the
 * next sweep asks for `updatedAt >= mark - OVERLAP_MS`. Comparing Linear timestamps with Linear timestamps means a
 * platform/Linear clock difference cannot skip a change; the overlap covers a change committed late, and the dedupe
 * makes re-fetching harmless. Only the first run, which has no mark, reads the platform clock: it seeds from the newest
 * `received_at` in the ledger (else a 24 hour look-back) and the same overlap covers the clock difference.
 *
 * Progress. Linear returns the newest change first (`orderBy: updatedAt`), so a part-way sweep cannot move the mark.
 * The state row keeps the sweep's fixed `since`, the kind it is on and the page cursor; the next run resumes there.
 * The mark moves only when every kind has been swept.
 *
 * Records, all in `linear_events` (no schema change):
 *   - `catch-up:state`       one row, upserted after every page: mark, sweep progress, rate-limit not-before;
 *   - `catch-up:<runId>`     one row per run that called Linear, written last: outcome and counts;
 *   - `catch-up:<Type>:<id>:<updatedAt>` the ledger row of each fetched change (dedupe key).
 * The `sha256:` ids of webhook deliveries cannot collide with these.
 */
import { applyNormalisedEvent, rowWithKey, type IngestTables } from "./ingest.ts";
import { normaliseWebhook } from "./webhook.ts";
import { LinearErrorCode, LinearErrorHttpStatus } from "./errors.ts";
import { resolveCatchUpSettings } from "./settings.ts";

/** The slice of the BFF types this file uses (structural, so the module needs no runtime import). */
export type CatchUpRequest = { query: string; variables: Record<string, unknown> };
export type CatchUpResponse = { status: number; headers: Record<string, string>; body: unknown };
/** Performs one read of the Linear GraphQL API with the install credential. Injected. */
export type CatchUpSender = (req: CatchUpRequest) => Promise<CatchUpResponse>;

/** The credential role the manifest `requires` entry and the `egress authenticated_send` grant name. */
export const LINEAR_ROLE = "linear-api";
/** The only destination the catch-up sends to. The install's binding pins the same host. */
export const LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql";

/** The slice of the runtime's `k9o.credentials` this file uses (structural). */
export type CatchUpCredentials = {
  send(
    role: string,
    request: { method: string; url: string; headers?: Record<string, string>; body?: string },
  ): Promise<{ status: number; headers: Record<string, string>; body: Uint8Array }>;
};

/** The platform refused the send because the install has no usable Linear credential. Not a failure of the run's own work. */
export class CatchUpRefusal extends Error {
  constructor(readonly refusal: string, message: string, readonly retryable: boolean) {
    super(message);
    this.name = "CatchUpRefusal";
  }
}

/**
 * The two failed-send shapes of `credentials/linear-api/send` that mean "no usable Linear credential", read from
 * `error.code` first and `error.context.reason` second. Nothing else is a refusal (a rate limit, a permission error or any
 * other code propagates), and neither the message text nor a top-level `reason`-style code is looked at.
 *   - 409 K9O_CREDENTIAL_ROLE_UNBOUND, reason not_connected | reauthorization_required | revoked_by_vendor:
 *     an operator must reconnect Linear; not retryable, no fallback credential.
 *   - K9O_UPSTREAM_UNAVAILABLE, reason install_oauth_unavailable | reveal_failed | key_rotation_in_progress: the platform's credential store is
 *     not available; transient, the next scheduled run tries again.
 */
const UNBOUND_REASONS = new Set(["not_connected", "reauthorization_required", "revoked_by_vendor"]);
const UNAVAILABLE_REASONS = new Set(["install_oauth_unavailable", "reveal_failed", "key_rotation_in_progress"]);

function classifyRefusal(e: unknown): { refusal: string; retryable: boolean } | null {
  if (e === null || typeof e !== "object") return null;
  const o = e as Record<string, unknown>;
  const ctx = isObj(o["context"]) ? o["context"] : {};
  const reason = ctx["reason"];
  if (typeof reason !== "string") return null;
  if (o["code"] === "K9O_CREDENTIAL_ROLE_UNBOUND" && UNBOUND_REASONS.has(reason)) return { refusal: reason, retryable: false };
  if (o["code"] === "K9O_UPSTREAM_UNAVAILABLE" && UNAVAILABLE_REASONS.has(reason)) return { refusal: reason, retryable: true };
  return null;
}

/**
 * The production sender, built per dispatch from the request's client (`client.credentials`), never at module scope.
 * One POST of `{ query, variables }` to LINEAR_GRAPHQL_URL for role LINEAR_ROLE; the platform adds the Authorization
 * header inside its own boundary, so none is set here and no token is ever seen. A "Linear is not connected" refusal
 * becomes a CatchUpRefusal; every other platform error propagates unchanged.
 */
export function credentialsCatchUpSender(credentials: CatchUpCredentials): CatchUpSender {
  return async (req) => {
    let res: Awaited<ReturnType<CatchUpCredentials["send"]>>;
    try {
      res = await credentials.send(LINEAR_ROLE, {
        method: "POST",
        url: LINEAR_GRAPHQL_URL,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: req.query, variables: req.variables }),
      });
    } catch (e) {
      const c = classifyRefusal(e);
      if (c !== null) {
        throw new CatchUpRefusal(
          c.refusal,
          c.retryable
            ? "The platform could not use the Linear credential for this send; the next scheduled run tries again."
            : "The platform has no usable Linear credential for this install; an operator must reconnect Linear.",
          c.retryable,
        );
      }
      throw e;
    }
    const text = new TextDecoder().decode(res.body);
    let body: unknown = text;
    try { body = JSON.parse(text); } catch { /* a non-JSON answer stays text and fails the run as "no data" */ }
    return { status: res.status, headers: res.headers, body };
  };
}

export const CATCH_UP_PATH = "/schedules/catch-up";
export const CATCH_UP_SCHEDULE_NAME = "linear-catch-up";
export const STATE_ID = "catch-up:state";

export const OVERLAP_MS = 60 * 60 * 1000;
export const FIRST_RUN_LOOKBACK_MS = 24 * 60 * 60 * 1000;
/** Used when Linear's rate-limit response names no reset time. */
export const DEFAULT_RETRY_MS = 60 * 1000;
export const MAX_PAGES_PER_RUN = 20;
export const MAX_ENTITIES_PER_RUN = 1000;
/** A seed scan reads at most this many ledger rows (the tables API caps a read at 1000 rows). */
const SEED_SCAN_LIMIT = 1000;

export type Kind = "Issue" | "Project" | "Comment" | "Cycle";
/**
 * Page sizes against Linear's documented complexity rule (each property 0.1, each object 1, a connection multiplies its
 * children by `first`; 10,000 per query maximum). Worked from that rule, not measured against `X-Complexity`:
 *   Issue   ~63 per node (labels(first: 50) dominates)  x 50  ~= 3,150
 *   Project ~59 per node (teams(first: 50))             x 50  ~= 2,950
 *   Comment ~4 per node                                 x 100 ~=   370
 *   Cycle   ~3 per node                                 x 100 ~=   300
 */
export const KINDS: ReadonlyArray<{ kind: Kind; connection: string; pageSize: number; fields: string }> = [
  {
    kind: "Issue",
    connection: "issues",
    pageSize: 50,
    fields: `id identifier title description priority estimate dueDate createdAt updatedAt
      state { name } team { id } project { id } assignee { email } creator { email } labels(first: 50) { nodes { id } }`,
  },
  {
    kind: "Project",
    connection: "projects",
    pageSize: 50,
    fields: `id name description state progress createdAt updatedAt lead { email } teams(first: 50) { nodes { id } }`,
  },
  { kind: "Comment", connection: "comments", pageSize: 100, fields: `id body editedAt createdAt updatedAt issue { id } user { email }` },
  { kind: "Cycle", connection: "cycles", pageSize: 100, fields: `id number name startsAt endsAt completedAt progress updatedAt team { id }` },
];

const ORGANIZATION_QUERY = "query CatchUpOrganization { organization { id } }";

export function buildPageQuery(index: number, sinceIso: string): string {
  const k = KINDS[index];
  if (k === undefined) throw new Error(`catch-up: no kind at index ${index}`);
  if (!/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(sinceIso)) throw new Error("catch-up: since is not an ISO UTC timestamp");
  return `query CatchUp${k.kind}($first: Int!, $after: String) {
  ${k.connection}(first: $first, after: $after, orderBy: updatedAt, filter: { updatedAt: { gte: "${sinceIso}" } }) {
    nodes { ${k.fields} }
    pageInfo { hasNextPage endCursor }
  }
}`;
}

/** Read-only guard: one GraphQL query, never a mutation or subscription. */
export function assertQueryOnly(doc: string): void {
  if (!/^\s*query\b/.test(doc) || /\b(mutation|subscription)\b/i.test(doc)) {
    throw new Error("catch-up: refusing to send a document that is not a read-only query");
  }
}

type Sweep = { since: string; kind_index: number; after: string | null; max_updated: string | null; started_at?: string | undefined };
export type CatchUpState = {
  organizationId: string | null;
  watermark: string | null;
  sweep: Sweep | null;
  retry_not_before: string | null;
};

export type KindCounts = { pages: number; fetched: number };
export type RunCounts = {
  pages: number;
  fetched: number;
  applied: number;
  duplicates: number;
  stale: number;
  /** Pages and entities per kind this run, so a kind that returned nothing is visible. The organization lookup is not counted. */
  by_kind: Record<string, KindCounts>;
};

export type CatchUpResult =
  | { status: "refused"; code: string; message: string; refusal?: string; retryable?: boolean }
  | { status: "deferred"; retry_not_before: string }
  | { status: "disabled" }
  | { status: "complete" | "partial" | "rate_limited"; run_id: string; counts: RunCounts; watermark: string | null; retry_not_before: string | null }
  | { status: "failed"; run_id: string; code: string; message: string; counts: RunCounts };

export type CatchUpDeps = {
  tables: IngestTables;
  sender?: CatchUpSender | undefined;
  nowMs?: number;
  newRunId?: () => string;
  maxPages?: number;
  maxEntities?: number;
  /** Install settings (see settings.ts); each defaults to the module constant when absent. */
  enabled?: boolean;
  overlapMs?: number;
  firstRunLookbackMs?: number;
};

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const iso = (ms: number): string => new Date(ms).toISOString();
const msOf = (v: unknown): number => (typeof v === "string" ? Date.parse(v) : Number.NaN);

function readPayload(row: Record<string, unknown> | undefined): Record<string, unknown> | null {
  if (row === undefined) return null;
  let p = row["payload"];
  if (typeof p === "string") {
    try { p = JSON.parse(p); } catch { return null; }
  }
  return isObj(p) ? p : null;
}

/**
 * One-off: rows written before the keys became snake_case spell them camelCase. Where only the old spelling is present the
 * value moves to the new key, and the caller writes the row back once, so nothing reads the old spelling afterwards.
 */
function migrateOldKeys(p: Record<string, unknown>): { payload: Record<string, unknown>; migrated: boolean } {
  let migrated = false;
  const out: Record<string, unknown> = { ...p };
  const move = (o: Record<string, unknown>, oldKey: string, newKey: string): void => {
    if (oldKey in o && !(newKey in o)) {
      o[newKey] = o[oldKey];
      delete o[oldKey];
      migrated = true;
    }
  };
  move(out, "retryNotBefore", "retry_not_before");
  move(out, "runId", "run_id");
  if (isObj(out["sweep"])) {
    const sw: Record<string, unknown> = { ...out["sweep"] };
    move(sw, "kindIndex", "kind_index");
    move(sw, "maxUpdated", "max_updated");
    move(sw, "startedAt", "started_at");
    out["sweep"] = sw;
  }
  return { payload: out, migrated };
}

async function loadState(tables: IngestTables, stamp: string): Promise<CatchUpState | null> {
  const r = await tables.query("linear_events", { delivery_id: STATE_ID }, { limit: 1 });
  const raw = readPayload(rowWithKey(r.rows, { delivery_id: STATE_ID }));
  if (raw === null) return null;
  const { payload: p, migrated } = migrateOldKeys(raw);
  const s = p["sweep"];
  const sweep: Sweep | null =
    isObj(s) && typeof s["since"] === "string" && typeof s["kind_index"] === "number"
      ? {
          since: s["since"],
          kind_index: s["kind_index"],
          after: typeof s["after"] === "string" ? s["after"] : null,
          max_updated: typeof s["max_updated"] === "string" ? s["max_updated"] : null,
          started_at: typeof s["started_at"] === "string" ? s["started_at"] : undefined,
        }
      : null;
  const state: CatchUpState = {
    organizationId: typeof p["organizationId"] === "string" ? p["organizationId"] : null,
    watermark: typeof p["watermark"] === "string" ? p["watermark"] : null,
    sweep,
    retry_not_before: typeof p["retry_not_before"] === "string" ? p["retry_not_before"] : null,
  };
  if (migrated) await saveState(tables, state, typeof p["run_id"] === "string" ? p["run_id"] : "", stamp);
  return state;
}

async function saveState(tables: IngestTables, st: CatchUpState, runId: string, stamp: string): Promise<void> {
  await tables.upsert(
    "linear_events",
    {
      delivery_id: STATE_ID,
      event_type: "CatchUp",
      action: "state",
      organization_id: st.organizationId ?? "",
      // Ids, timestamps and opaque cursors only; no text from Linear.
      payload: { type: "CatchUp", run_id: runId, organizationId: st.organizationId, watermark: st.watermark, sweep: st.sweep, retry_not_before: st.retry_not_before },
      received_at: stamp,
    },
    { conflictTarget: ["delivery_id"] },
  );
}

async function recordRun(
  tables: IngestTables,
  runId: string,
  outcome: string,
  st: CatchUpState,
  counts: RunCounts,
  stamp: string,
): Promise<void> {
  await tables.upsert(
    "linear_events",
    {
      delivery_id: `catch-up:${runId}`,
      event_type: "CatchUp",
      action: "run",
      organization_id: st.organizationId ?? "",
      payload: { type: "CatchUp", run_id: runId, outcome, watermark: st.watermark, retry_not_before: st.retry_not_before, ...counts },
      received_at: stamp,
    },
    { conflictTarget: ["delivery_id"] },
  );
}

/** Seed for a first run: newest webhook `received_at` in the ledger, else a look-back from now. */
async function seedMs(tables: IngestTables, nowMs: number, lookbackMs: number): Promise<number> {
  const r = await tables.query("linear_events", {}, { limit: SEED_SCAN_LIMIT });
  let best = Number.NEGATIVE_INFINITY;
  for (const row of r.rows) {
    if (row["event_type"] === "CatchUp") continue;
    const t = typeof row["received_at"] === "string" || row["received_at"] instanceof Date ? Date.parse(String(row["received_at"])) : Number.NaN;
    if (Number.isFinite(t) && t > best) best = t;
  }
  return Number.isFinite(best) ? Math.min(best, nowMs) : nowMs - lookbackMs;
}

type RateLimit = { retry_not_before: string };

function header(h: Record<string, string>, name: string): string | undefined {
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(h)) if (k.toLowerCase() === want) return v;
  return undefined;
}

/** Linear documents HTTP 429 with `extensions.code` RATELIMITED and a `Retry-After` in seconds; the reset headers are epoch ms. */
function rateLimitOf(res: CatchUpResponse, nowMs: number): RateLimit | null {
  const errs = isObj(res.body) && Array.isArray(res.body["errors"]) ? (res.body["errors"] as unknown[]) : [];
  const coded = errs.some((e) => isObj(e) && isObj(e["extensions"]) && e["extensions"]["code"] === "RATELIMITED");
  if (res.status !== 429 && !coded) return null;
  const secs = Number(header(res.headers, "retry-after"));
  let at = Number.isFinite(secs) && secs >= 0 && header(res.headers, "retry-after") !== undefined ? nowMs + secs * 1000 : Number.NaN;
  if (!Number.isFinite(at)) {
    const resets = ["x-ratelimit-requests-reset", "x-ratelimit-complexity-reset"]
      .map((n) => Number(header(res.headers, n)))
      .filter((n) => Number.isFinite(n) && n > nowMs);
    at = resets.length > 0 ? Math.max(...resets) : nowMs + DEFAULT_RETRY_MS;
  }
  return { retry_not_before: iso(at) };
}

/** Linear's text is untrusted: drop C0 control characters (and DEL), collapse whitespace, bound the length. */
function cleanMessage(m: string): string {
  return m.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
}

type PageOutcome =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; limited: RateLimit }
  | { ok: false; failed: { code: string; message: string } };

async function send(sender: CatchUpSender, doc: string, variables: Record<string, unknown>, nowMs: number): Promise<PageOutcome> {
  assertQueryOnly(doc);
  const res = await sender({ query: doc, variables });
  const limited = rateLimitOf(res, nowMs);
  if (limited !== null) return { ok: false, limited };
  if (res.status < 200 || res.status >= 300) {
    const errs = isObj(res.body) && Array.isArray(res.body["errors"]) ? res.body["errors"] : [];
    const first = errs[0];
    const why = isObj(first) && typeof first["message"] === "string" ? `: ${cleanMessage(first["message"])}` : "";
    return { ok: false, failed: { code: "LINEAR_UPSTREAM_ERROR", message: `Linear answered HTTP ${res.status}${why}` } };
  }
  if (isObj(res.body) && Array.isArray(res.body["errors"]) && res.body["errors"].length > 0) {
    // Linear's message is relayed text: control characters stripped, whitespace collapsed, the first one only, bounded. Our query carries no ledger value or credential, so none can be echoed back.
    const first = res.body["errors"][0];
    const why = isObj(first) && typeof first["message"] === "string" ? `: ${cleanMessage(first["message"])}` : "";
    return { ok: false, failed: { code: LinearErrorCode.GRAPHQL_QUERY_INVALID, message: `Linear returned GraphQL errors${why}` } };
  }
  const data = isObj(res.body) ? res.body["data"] : null;
  if (!isObj(data)) return { ok: false, failed: { code: LinearErrorCode.GRAPHQL_QUERY_INVALID, message: "Linear response carried no data" } };
  return { ok: true, data };
}

const ENTITY_TABLE: Record<string, { table: string; key: string }> = {
  Issue: { table: "linear_issues", key: "issue_id" },
  Project: { table: "linear_projects", key: "project_id" },
  Comment: { table: "linear_comments", key: "comment_id" },
};

/** Applies one fetched node through the webhook write path. Returns what happened. */
async function applyNode(
  kind: Kind,
  node: Record<string, unknown>,
  organizationId: string,
  tables: IngestTables,
  nowMs: number,
): Promise<"applied" | "duplicate" | "stale" | "skipped"> {
  const id = typeof node["id"] === "string" ? node["id"] : "";
  const updatedAt = typeof node["updatedAt"] === "string" ? node["updatedAt"] : "";
  if (id === "" || updatedAt === "") return "skipped";

  // Deterministic and disjoint from the webhook key (`sha256:<hex>`): the same change fetched twice is one ledger row.
  const eventId = `catch-up:${kind}:${id}:${updatedAt}`;
  const seen = await tables.query("linear_events", { delivery_id: eventId }, { limit: 1 });
  if (rowWithKey(seen.rows, { delivery_id: eventId }) !== undefined) return "duplicate";

  // A webhook may already have stored this item at the same or a newer state; never write an older snapshot over it.
  let stale = false;
  const ent = ENTITY_TABLE[kind];
  if (ent !== undefined) {
    const r = await tables.query(ent.table, { organization_id: organizationId, [ent.key]: id }, { limit: 1 });
    const have = rowWithKey(r.rows, { organization_id: organizationId, [ent.key]: id });
    const haveMs = have === undefined ? Number.NaN : msOf(have["updated_at_linear"] instanceof Date ? have["updated_at_linear"].toISOString() : have["updated_at_linear"]);
    stale = Number.isFinite(haveMs) && haveMs >= Date.parse(updatedAt);
  }

  // Linear's Comment has `editedAt`, not a boolean `edited` (the webhook normaliser reads `edited`, so derive it here).
  const data = kind === "Comment" ? { ...node, edited: typeof node["editedAt"] === "string" && node["editedAt"] !== "" } : node;
  const body = { type: kind, action: "catch-up", organizationId, createdAt: updatedAt, data };
  const event = { ...normaliseWebhook(eventId, body), receivedAtMs: nowMs };
  await applyNormalisedEvent(event, eventId, tables, nowMs, { writeEntities: !stale });
  return stale ? "stale" : "applied";
}

export async function runCatchUp(deps: CatchUpDeps): Promise<CatchUpResult> {
  if (deps.enabled === false) return { status: "disabled" };
  try {
    return await runSweep(deps);
  } catch (e) {
    // The platform has no Linear credential for this install: a clean refusal, no run row and no success claimed.
    // Pages applied before the refusal keep their saved progress; the next run resumes there.
    if (e instanceof CatchUpRefusal) {
      return {
        status: "refused",
        code: LinearErrorCode.CREDENTIAL_PATH_UNAVAILABLE,
        refusal: e.refusal,
        retryable: e.retryable,
        message: `The platform refused the Linear send (${e.refusal}). ${e.retryable ? "The next scheduled run tries again." : "An operator must reconnect Linear."} Nothing further was fetched and no run was recorded as complete.`,
      };
    }
    throw e;
  }
}

async function runSweep(deps: CatchUpDeps): Promise<CatchUpResult> {
  const { tables, sender } = deps;
  const nowMs = deps.nowMs ?? Date.now();
  if (sender === undefined) {
    return {
      status: "refused",
      code: LinearErrorCode.CREDENTIAL_PATH_UNAVAILABLE,
      message:
        "The outage catch-up reads Linear with the install credential, and no sender for it was provided to this run. Nothing was fetched and nothing was recorded.",
    };
  }

  const state: CatchUpState = (await loadState(tables, iso(nowMs))) ?? { organizationId: null, watermark: null, sweep: null, retry_not_before: null };
  if (state.retry_not_before !== null && Date.parse(state.retry_not_before) > nowMs) {
    return { status: "deferred", retry_not_before: state.retry_not_before };
  }
  state.retry_not_before = null;

  const runId = (deps.newRunId ?? (() => crypto.randomUUID()))();
  const stamp = iso(nowMs);
  const counts: RunCounts = { pages: 0, fetched: 0, applied: 0, duplicates: 0, stale: 0, by_kind: {} };
  const maxPages = deps.maxPages ?? MAX_PAGES_PER_RUN;
  const maxEntities = deps.maxEntities ?? MAX_ENTITIES_PER_RUN;

  const stop = async (status: "partial" | "rate_limited", limited?: RateLimit): Promise<CatchUpResult> => {
    if (limited !== undefined) state.retry_not_before = limited.retry_not_before;
    await saveState(tables, state, runId, stamp);
    await recordRun(tables, runId, status, state, counts, stamp);
    return { status, run_id: runId, counts, watermark: state.watermark, retry_not_before: state.retry_not_before };
  };

  if (state.organizationId === null) {
    const o = await send(sender, ORGANIZATION_QUERY, {}, nowMs);
    if (!o.ok) {
      if ("limited" in o) return stop("rate_limited", o.limited);
      return { status: "failed", run_id: runId, ...o.failed, counts };
    }
    const org = o.data["organization"];
    const id = isObj(org) && typeof org["id"] === "string" ? org["id"] : "";
    if (id === "") return { status: "failed", run_id: runId, code: LinearErrorCode.GRAPHQL_QUERY_INVALID, message: "Linear returned no organization id", counts };
    state.organizationId = id;
  }
  const organizationId = state.organizationId;

  if (state.sweep === null) {
    const base = state.watermark !== null ? Date.parse(state.watermark) : await seedMs(tables, nowMs, deps.firstRunLookbackMs ?? FIRST_RUN_LOOKBACK_MS);
    state.sweep = { since: iso(base - (deps.overlapMs ?? OVERLAP_MS)), kind_index: 0, after: null, max_updated: null, started_at: stamp };
  }
  const sweep = state.sweep;

  while (sweep.kind_index < KINDS.length) {
    if (counts.pages >= maxPages || counts.fetched >= maxEntities) return stop("partial");
    const k = KINDS[sweep.kind_index]!;
    const page = await send(
      sender,
      buildPageQuery(sweep.kind_index, sweep.since),
      { first: k.pageSize, after: sweep.after },
      nowMs,
    );
    if (!page.ok) {
      if ("limited" in page) return stop("rate_limited", page.limited);
      await saveState(tables, state, runId, stamp);
      return { status: "failed", run_id: runId, ...page.failed, counts };
    }
    const conn = page.data[k.connection];
    const nodes = isObj(conn) && Array.isArray(conn["nodes"]) ? (conn["nodes"] as unknown[]) : [];
    const info = isObj(conn) && isObj(conn["pageInfo"]) ? conn["pageInfo"] : {};
    counts.pages++;
    const kc = (counts.by_kind[k.kind] ??= { pages: 0, fetched: 0 });
    kc.pages++;

    for (const n of nodes) {
      if (!isObj(n)) continue;
      counts.fetched++;
      kc.fetched++;
      const r = await applyNode(k.kind, n, organizationId, tables, nowMs);
      if (r === "applied") counts.applied++;
      else if (r === "duplicate") counts.duplicates++;
      else if (r === "stale") counts.stale++;
      const u = n["updatedAt"];
      if (typeof u === "string" && Number.isFinite(Date.parse(u)) && (sweep.max_updated === null || Date.parse(u) > Date.parse(sweep.max_updated))) {
        sweep.max_updated = u;
      }
    }

    const more = info["hasNextPage"] === true && typeof info["endCursor"] === "string";
    if (more) sweep.after = info["endCursor"] as string;
    else {
      sweep.kind_index++;
      sweep.after = null;
    }
    // Progress is saved after every page, so a run that stops here resumes at the next page and never starts over.
    await saveState(tables, state, runId, stamp);
  }

  const prev = state.watermark !== null ? Date.parse(state.watermark) : Number.NEGATIVE_INFINITY;
  const seen = sweep.max_updated !== null ? Date.parse(sweep.max_updated) : Number.NEGATIVE_INFINITY;
  // A finished sweep read everything changed since `since` as of when it began, so the watermark moves to that start even when
  // nothing changed; the overlap re-reads anything touched while the sweep ran. Sweeps saved before this field existed fall back to `since`.
  const started = sweep.started_at !== undefined ? Date.parse(sweep.started_at) : Date.parse(sweep.since);
  state.watermark = iso(Math.max(prev, seen, Number.isFinite(started) ? started : Number.NEGATIVE_INFINITY));
  state.sweep = null;
  await saveState(tables, state, runId, stamp);
  await recordRun(tables, runId, "complete", state, counts, stamp);
  return { status: "complete", run_id: runId, counts, watermark: state.watermark, retry_not_before: null };
}

// ---------------------------------------------------------------------------
// The schedule endpoint
// ---------------------------------------------------------------------------

type HandlerReq = { caller?: { kind: string } | undefined; origin?: { kind: string } | undefined };
type HandlerRes = { status: number; body: unknown };

/**
 * POST /schedules/catch-up — called by the platform scheduler with an empty body. Any other caller gets the 404 an
 * undeclared path gets. `senderFor` returns the sender for this dispatch, or undefined when none exists.
 */
export function makeCatchUpHandler<Ctx>(deps: {
  tablesFor: (ctx: Ctx) => IngestTables;
  senderFor: (ctx: Ctx) => CatchUpSender | undefined;
  /** The install's setting map (settings.ts), or undefined until a platform read exists; a failure reads as undefined. */
  configFor?: (ctx: Ctx) => Promise<unknown>;
  nowMs?: () => number;
}): (req: HandlerReq, ctx: Ctx) => Promise<HandlerRes> {
  return async (req, ctx) => {
    if (req.caller?.kind !== "schedule") return { status: 404, body: { code: "not_found", message: "No such route." } };
    let rawConfig: unknown;
    try { rawConfig = deps.configFor !== undefined ? await deps.configFor(ctx) : undefined; } catch { rawConfig = undefined; }
    const cfg = resolveCatchUpSettings(rawConfig);
    const r = await runCatchUp({
      tables: deps.tablesFor(ctx),
      sender: deps.senderFor(ctx),
      enabled: cfg.enabled,
      overlapMs: cfg.overlapMs,
      firstRunLookbackMs: cfg.firstRunLookbackMs,
      maxPages: cfg.maxPages,
      maxEntities: cfg.maxEntities,
      ...(deps.nowMs !== undefined ? { nowMs: deps.nowMs() } : {}),
    });
    if (r.status === "refused") {
      return {
        status: LinearErrorHttpStatus[LinearErrorCode.CREDENTIAL_PATH_UNAVAILABLE],
        body: { code: r.code, message: r.message, ...(r.refusal !== undefined ? { details: { refusal: r.refusal, retryable: r.retryable ?? false } } : {}) },
      };
    }
    if (r.status === "failed") return { status: 502, body: { code: r.code, message: r.message, details: { run_id: r.run_id, ...r.counts } } };
    return { status: 200, body: r };
  };
}
