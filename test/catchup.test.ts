import { describe, expect, test } from "bun:test";
import { manifest } from "../manifest.ts";
import { ingestDelivery, type IngestTables } from "../src/ingest.ts";
import {
  CATCH_UP_PATH,
  KINDS,
  buildPageQuery,
  OVERLAP_MS,
  FIRST_RUN_LOOKBACK_MS,
  STATE_ID,
  makeCatchUpHandler,
  runCatchUp,
  LINEAR_GRAPHQL_URL,
  LINEAR_ROLE,
  credentialsCatchUpSender,
  type CatchUpCredentials,
  type CatchUpRequest,
  type CatchUpResponse,
  type CatchUpSender,
} from "../src/catchup.ts";
import { resolveCatchUpSettings } from "../src/settings.ts";
import { manifest as linearManifest } from "../manifest.ts";

type Row = Record<string, unknown>;

function fakeTables(seed: Record<string, Row[]> = {}) {
  const store = new Map<string, Row[]>(Object.entries(seed).map(([k, v]) => [k, [...v]]));
  const writes: Array<{ table: string; row: Row }> = [];
  const tables: IngestTables = {
    async upsert(name, row, o) {
      writes.push({ table: name, row });
      const rows = store.get(name) ?? [];
      const key = o?.conflictTarget ?? [];
      const i = rows.findIndex((r) => key.length > 0 && key.every((k) => r[k] === row[k]));
      if (i >= 0) rows[i] = row;
      else rows.push(row);
      store.set(name, rows);
      return { rowCount: 1 };
    },
    async query(name, filter, o) {
      const rows = (store.get(name) ?? []).filter((r) => Object.entries(filter ?? {}).every(([k, v]) => r[k] === v));
      return { rows: rows.slice(0, o?.limit ?? Infinity) };
    },
  };
  return { tables, store, writes };
}

const NOW = Date.parse("2026-11-20T12:00:00.000Z");
const iso = (ms: number) => new Date(ms).toISOString();

type Item = Record<string, unknown> & { id: string; updatedAt: string };
const issue = (n: number, updatedAt: string): Item => ({
  id: `iss_${n}`, identifier: `ENG-${n}`, title: `t${n}`, description: "d", priority: 2, estimate: null, dueDate: null,
  createdAt: "2026-01-01T00:00:00.000Z", updatedAt, state: { name: "Todo" }, team: { id: "team_1" }, project: null,
  assignee: { email: " Ann@Example.com " }, creator: null, labels: { nodes: [{ id: "l1" }] },
});
const comment = (n: number, updatedAt: string): Item => ({
  id: `cm_${n}`, body: "hello", editedAt: null, createdAt: updatedAt, updatedAt, issue: { id: "iss_1" }, user: { email: "bob@example.com" },
});

/** A scripted Linear: serves items per connection, newest first, filtered by the `since` literal, paged by an index cursor. */
function fakeLinear(data: Partial<Record<"issues" | "projects" | "comments" | "cycles", Item[]>>, opts: { limitOnCall?: number; headers?: Record<string, string> } = {}) {
  const calls: CatchUpRequest[] = [];
  const sender: CatchUpSender = async (req) => {
    calls.push(req);
    if (opts.limitOnCall !== undefined && calls.length === opts.limitOnCall) {
      return { status: 429, headers: opts.headers ?? { "Retry-After": "120" }, body: { errors: [{ message: "rl", extensions: { code: "RATELIMITED" } }] } };
    }
    if (req.query.includes("CatchUpOrganization")) return ok({ organization: { id: "org_1" } });
    const conn = /\b(issues|projects|comments|cycles)\(first/.exec(req.query)?.[1] as "issues" | "projects" | "comments" | "cycles";
    const since = Date.parse(/gte: "([^"]+)"/.exec(req.query)![1]!);
    const first = req.variables["first"] as number;
    const all = (data[conn] ?? []).filter((i) => Date.parse(i.updatedAt) >= since).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    const start = req.variables["after"] ? Number(req.variables["after"]) : 0;
    const nodes = all.slice(start, start + Math.min(first, 2)); // Linear-side page of 2 to force paging
    const end = start + nodes.length;
    return ok({ [conn]: { nodes, pageInfo: { hasNextPage: end < all.length, endCursor: String(end) } } });
  };
  return { sender, calls };
}
const ok = (data: unknown): CatchUpResponse => ({ status: 200, headers: {}, body: { data } });

const ids = (f: ReturnType<typeof fakeTables>) => (f.store.get("linear_events") ?? []).map((r) => r["delivery_id"] as string);
const statePayload = (f: ReturnType<typeof fakeTables>) =>
  (f.store.get("linear_events") ?? []).find((r) => r["delivery_id"] === STATE_ID)?.["payload"] as Record<string, any>;

describe("outage catch-up", () => {
  test("(a) first run with no ledger rows looks back 24h plus the overlap, applies through the webhook write path, ledger last", async () => {
    const f = fakeTables();
    const lin = fakeLinear({ issues: [issue(1, iso(NOW - 3600_000))] });
    const r = await runCatchUp({ tables: f.tables, sender: lin.sender, nowMs: NOW, newRunId: () => "run1" });
    expect(r.status).toBe("complete");
    const since = /gte: "([^"]+)"/.exec(lin.calls[1]!.query)![1];
    expect(since).toBe(iso(NOW - FIRST_RUN_LOOKBACK_MS - OVERLAP_MS));
    const order = f.writes.map((w) => w.table);
    expect(order.indexOf("linear_issues")).toBeLessThan(order.indexOf("linear_events"));
    expect(f.writes.find((w) => w.table === "linear_issues")!.row["issue_id"]).toBe("iss_1");
    expect(f.writes.find((w) => w.table === "linear_issue_people" && w.row["role"] === "assignee")!.row["email"]).toBe("ann@example.com");
    expect(ids(f)).toContain("catch-up:Issue:iss_1:" + iso(NOW - 3600_000));
    expect(ids(f)).toContain("catch-up:run1");
    // the ledger row keeps ids and types only
    const led = (f.store.get("linear_events") ?? []).find((r) => String(r["delivery_id"]).startsWith("catch-up:Issue"))!;
    expect(Object.keys(led["payload"] as object).sort()).toEqual(["action", "data_id", "organizationId", "type", "webhookTimestamp"]);
    expect(JSON.stringify(led)).not.toContain("hello");
  });

  test("(b) with ledger rows the sweep starts at the newest received_at minus the overlap; later runs use the Linear-clock mark", async () => {
    const f = fakeTables({ linear_events: [
      { delivery_id: "sha256:a", event_type: "Issue", action: "create", organization_id: "org_1", payload: {}, received_at: "2026-11-20T09:00:00.000Z" },
      { delivery_id: "sha256:b", event_type: "Issue", action: "update", organization_id: "org_1", payload: {}, received_at: "2026-11-20T10:00:00.000Z" },
    ] });
    const lin = fakeLinear({ issues: [issue(1, "2026-11-20T11:00:00.000Z")] });
    await runCatchUp({ tables: f.tables, sender: lin.sender, nowMs: NOW });
    expect(/gte: "([^"]+)"/.exec(lin.calls[1]!.query)![1]).toBe(iso(Date.parse("2026-11-20T10:00:00.000Z") - OVERLAP_MS));
    // a finished sweep moves the mark to when it began (NOW), past the newest item it saw
    expect(statePayload(f)["watermark"]).toBe(iso(NOW));
    const lin2 = fakeLinear({});
    await runCatchUp({ tables: f.tables, sender: lin2.sender, nowMs: NOW + 3600_000 });
    // organization id is stored, so the next run goes straight to the pages; since = mark - overlap, not the platform clock
    expect(/gte: "([^"]+)"/.exec(lin2.calls[0]!.query)![1]).toBe(iso(NOW - OVERLAP_MS));
  });

  test("(b2) an idle organization still advances the mark on a complete sweep, and the run row carries per-kind counts", async () => {
    const f = fakeTables();
    const lin = fakeLinear({});
    const r = await runCatchUp({ tables: f.tables, sender: lin.sender, nowMs: NOW, newRunId: () => "idle1" });
    expect(r.status).toBe("complete");
    expect(statePayload(f)["watermark"]).toBe(iso(NOW));
    const run = (f.store.get("linear_events") ?? []).find((x) => x["delivery_id"] === "catch-up:idle1")!;
    const bk = (run["payload"] as Record<string, unknown>)["by_kind"] as Record<string, { pages: number; fetched: number }>;
    expect(Object.keys(bk).sort()).toEqual(["Comment", "Cycle", "Issue", "Project"]);
    for (const v of Object.values(bk)) expect(v).toEqual({ pages: 1, fetched: 0 });
    await runCatchUp({ tables: f.tables, sender: lin.sender, nowMs: NOW + 3600_000 });
    expect(statePayload(f)["watermark"]).toBe(iso(NOW + 3600_000));
  });

  test("(c) pages across Linear pages, stops at the page budget, and resumes from the saved cursor instead of starting over", async () => {
    const f = fakeTables();
    const items = [1, 2, 3, 4, 5].map((n) => issue(n, iso(NOW - n * 60_000)));
    const lin = fakeLinear({ issues: items });
    const r1 = await runCatchUp({ tables: f.tables, sender: lin.sender, nowMs: NOW, maxPages: 2, newRunId: () => "r1" });
    expect(r1.status).toBe("partial");
    expect(statePayload(f)["sweep"]).toMatchObject({ kind_index: 0, after: "4" });
    expect(statePayload(f)["watermark"]).toBeNull();
    const before = lin.calls.length;
    const r2 = await runCatchUp({ tables: f.tables, sender: lin.sender, nowMs: NOW + 1000, newRunId: () => "r2" });
    expect(r2.status).toBe("complete");
    // the resumed run's first issues call carries the saved cursor and the same fixed `since`
    const first = lin.calls[before]!;
    expect(first.variables["after"]).toBe("4");
    expect(/gte: "([^"]+)"/.exec(first.query)![1]).toBe(iso(NOW - FIRST_RUN_LOOKBACK_MS - OVERLAP_MS));
    expect((f.store.get("linear_issues") ?? []).length).toBe(5);
    expect(r2.status === "complete" && r2.counts.fetched).toBe(1);
  });

  test("a change cap also stops the run partway", async () => {
    const f = fakeTables();
    const lin = fakeLinear({ issues: [1, 2, 3, 4].map((n) => issue(n, iso(NOW - n * 60_000))) });
    const r = await runCatchUp({ tables: f.tables, sender: lin.sender, nowMs: NOW, maxEntities: 2 });
    expect(r.status).toBe("partial");
    expect((f.store.get("linear_issues") ?? []).length).toBe(2);
  });

  test("(d) a rate-limited response stops cleanly, records the stop, and the next run defers until Retry-After passes", async () => {
    const f = fakeTables();
    const lin = fakeLinear({ issues: [1, 2, 3, 4].map((n) => issue(n, iso(NOW - n * 60_000))) }, { limitOnCall: 3 });
    const r = await runCatchUp({ tables: f.tables, sender: lin.sender, nowMs: NOW, newRunId: () => "rl" });
    expect(r).toMatchObject({ status: "rate_limited", retry_not_before: iso(NOW + 120_000) });
    expect(ids(f)).toContain("catch-up:rl");
    expect((f.store.get("linear_events") ?? []).find((x) => x["delivery_id"] === "catch-up:rl")!["payload"]).toMatchObject({ outcome: "rate_limited" });
    expect(statePayload(f)["sweep"]).toMatchObject({ after: "2" });
    const calls = lin.calls.length;
    const early = await runCatchUp({ tables: f.tables, sender: lin.sender, nowMs: NOW + 60_000 });
    expect(early).toEqual({ status: "deferred", retry_not_before: iso(NOW + 120_000) });
    expect(lin.calls.length).toBe(calls);
    const later = await runCatchUp({ tables: f.tables, sender: lin.sender, nowMs: NOW + 121_000 });
    expect(later.status).toBe("complete");
    expect((f.store.get("linear_issues") ?? []).length).toBe(4);
  });

  test("(d2) the RATELIMITED code on a 200/400 and a missing Retry-After fall back to the reset header, then a short default", async () => {
    const mk = (headers: Record<string, string>) => async (): Promise<CatchUpResponse> => ({ status: 400, headers, body: { errors: [{ extensions: { code: "RATELIMITED" } }] } });
    const a = fakeTables();
    const reset = NOW + 900_000;
    const ra = await runCatchUp({ tables: a.tables, sender: mk({ "X-RateLimit-Requests-Reset": String(reset) }), nowMs: NOW });
    expect(ra).toMatchObject({ status: "rate_limited", retry_not_before: iso(reset) });
    const b = fakeTables();
    const rb = await runCatchUp({ tables: b.tables, sender: mk({}), nowMs: NOW });
    expect(rb).toMatchObject({ status: "rate_limited", retry_not_before: iso(NOW + 60_000) });
  });

  test("(e) a re-fetched change already in the ledger is a duplicate; a webhook-stored newer row is not overwritten", async () => {
    const f = fakeTables();
    const items = [issue(1, "2026-11-20T11:00:00.000Z")];
    const lin = fakeLinear({ issues: items });
    await runCatchUp({ tables: f.tables, sender: lin.sender, nowMs: NOW });
    const writesAfterFirst = f.writes.filter((w) => w.table === "linear_issues").length;
    const r2 = await runCatchUp({ tables: f.tables, sender: lin.sender, nowMs: NOW + 3600_000 }); // overlap re-fetches it
    expect(r2.status === "complete" && r2.counts).toMatchObject({ fetched: 1, duplicates: 1, applied: 0 });
    expect(f.writes.filter((w) => w.table === "linear_issues").length).toBe(writesAfterFirst);

    // a webhook delivered a NEWER state first: the older fetched snapshot is ledgered but never written over it
    const g = fakeTables();
    await ingestDelivery({ deliveryId: "x", body: JSON.stringify({ type: "Issue", action: "update", organizationId: "org_1", data: { ...issue(1, "2026-11-20T11:30:00.000Z"), title: "newer" } }) }, g.tables, NOW);
    const r3 = await runCatchUp({ tables: g.tables, sender: fakeLinear({ issues: [issue(1, "2026-11-20T11:00:00.000Z")] }).sender, nowMs: NOW });
    expect(r3.status === "complete" && r3.counts.stale).toBe(1);
    expect((g.store.get("linear_issues") ?? [])[0]!["title"]).toBe("newer");
    // catch-up ids are disjoint from webhook ids
    expect(ids(g).filter((i) => i.startsWith("sha256:")).length).toBe(1);
  });

  test("(f) every call to the sender is a read-only query, and the guard refuses a mutation before the sender sees it", async () => {
    const f = fakeTables();
    const lin = fakeLinear({ issues: [issue(1, iso(NOW - 1000))], comments: [comment(1, iso(NOW - 1000))] });
    await runCatchUp({ tables: f.tables, sender: lin.sender, nowMs: NOW });
    expect(lin.calls.length).toBeGreaterThan(4);
    for (const c of lin.calls) {
      expect(c.query.trim().startsWith("query")).toBe(true);
      expect(/\b(mutation|subscription)\b/i.test(c.query)).toBe(false);
    }
    expect(new Set(KINDS.map((k) => k.kind))).toEqual(new Set(["Issue", "Project", "Comment", "Cycle"]));
    const { assertQueryOnly } = await import("../src/catchup.ts");
    expect(() => assertQueryOnly("mutation M { issueCreate(input: {}) { success } }")).toThrow();
    expect(() => assertQueryOnly("query Q { viewer { id } } mutation M { x }")).toThrow();
  });

  test("(g) with no sender the run refuses naming the credential path, fetches nothing and writes nothing", async () => {
    const f = fakeTables();
    const r = await runCatchUp({ tables: f.tables, nowMs: NOW });
    expect(r).toMatchObject({ status: "refused", code: "LINEAR_CREDENTIAL_PATH_UNAVAILABLE" });
    expect(f.writes).toEqual([]);
    expect(ids(f)).toEqual([]);
  });

  test("the schedule handler: 503 refusal with no sender, 404 for any caller but the scheduler, 200 on a run", async () => {
    const f = fakeTables();
    const refuse = makeCatchUpHandler<null>({ tablesFor: () => f.tables, senderFor: () => undefined });
    const res = await refuse({ caller: { kind: "schedule" }, origin: { kind: "system" } }, null);
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: "LINEAR_CREDENTIAL_PATH_UNAVAILABLE" });
    expect(f.writes).toEqual([]);
    expect((await refuse({ caller: { kind: "extension" } }, null)).status).toBe(404);
    expect((await refuse({}, null)).status).toBe(404);
    const lin = fakeLinear({});
    const run = makeCatchUpHandler<null>({ tablesFor: () => f.tables, senderFor: () => lin.sender, nowMs: () => NOW });
    const ok200 = await run({ caller: { kind: "schedule" } }, null);
    expect(ok200.status).toBe(200);
    expect(ok200.body).toMatchObject({ status: "complete" });
  });

  test("GraphQL errors fail the run and record no success", async () => {
    const f = fakeTables();
    const sender: CatchUpSender = async () => ({ status: 200, headers: {}, body: { errors: [{ message: "bad" }] } });
    const r = await runCatchUp({ tables: f.tables, sender, nowMs: NOW });
    expect(r.status).toBe("failed");
    expect(ids(f).some((i) => i.startsWith("catch-up:run") || (f.store.get("linear_events") ?? []).some((x) => x["action"] === "run"))).toBe(false);
  });

  test("Linear's error text is relayed without control characters", async () => {
    const f = fakeTables();
    const sender: CatchUpSender = async () => ({ status: 200, headers: {}, body: { errors: [{ message: "bad\u0000\u001b[31m field\u007f\nname" }] } });
    const r = await runCatchUp({ tables: f.tables, sender, nowMs: NOW });
    expect(r.status).toBe("failed");
    const msg = (r as { message: string }).message;
    expect(/[\u0000-\u001f\u007f]/.test(msg)).toBe(false);
    expect(msg).toContain("bad [31m field name");
  });
});

describe("manifest: the catch-up schedule", () => {
  const m = manifest as unknown as {
    external_endpoints?: Array<{ path: string; method: string; auth: string; min_role?: string }>;
    schedules?: Array<{ name: string; cron: string; invokes: string }>;
  };
  test("(h) the @hourly schedule invokes a declared auth 'schedule' endpoint that carries no min_role", () => {
    expect(m.schedules![0]).toEqual({ name: "linear-catch-up", cron: "@hourly", invokes: `POST:${CATCH_UP_PATH}` });
    expect(/^[a-z0-9-]{1,64}$/.test(m.schedules![0]!.name)).toBe(true);
    const ep = m.external_endpoints!.find((e) => `${e.method}:${e.path}` === m.schedules![0]!.invokes)!;
    expect(ep.auth).toBe("schedule");
    expect(ep).not.toHaveProperty("min_role");
  });
  test("no permission beyond tables, webhooks and the one egress send is added, and no prefix, pricing or tables create", () => {
    expect(manifest.permissions.map((p) => `${p.domain}.${p.action}`).sort()).toEqual(["egress.authenticated_send", "tables.read", "tables.schema", "tables.write", "webhooks.subscribe"]);
    expect(manifest.permissions.filter((p) => p.domain === "tables").every((p) => p.qualifier === "_self" && p.action !== "create")).toBe(true);
    expect(JSON.stringify(manifest)).not.toContain('"pricing"');
    expect(JSON.stringify(manifest)).not.toContain("runtime_api\":{\"prefix");
  });

  test("(a) declares the linear-api requirement exactly, with exactly the read, issues:create and comments:create scopes, and the egress grant for exactly that role", () => {
    expect(manifest.requires).toEqual([
      {
        role: "linear-api",
        shape: "oauth2_authorization_code",
        credential_source: "install",
        issuer: "linear",
        destination_hosts: ["api.linear.app"],
        oauth: { provider: "linear", scopes: ["read", "issues:create", "comments:create"] },
      },
    ]);
    expect(manifest.requires![0]!.oauth!.provider).toBe(manifest.requires![0]!.issuer!);
    const grants = manifest.permissions.filter((p) => p.domain === "egress" && p.action === "authenticated_send");
    expect(grants).toEqual([{ domain: "egress", action: "authenticated_send", qualifier: ["linear-api"] }]);
    expect(LINEAR_ROLE).toBe("linear-api");
  });
});

/** A fake of the platform's `credentials.send`: records every call and answers from a script. */
function fakeCredentials(answer: (n: number, role: string, req: { method: string; url: string; headers?: Record<string, string>; body?: string }) => { status: number; headers?: Record<string, string>; body: unknown } | Error) {
  const calls: Array<{ role: string; method: string; url: string; headers?: Record<string, string>; body?: string }> = [];
  const credentials: CatchUpCredentials = {
    async send(role, request) {
      calls.push({ role, ...request });
      const a = answer(calls.length, role, request);
      if (a instanceof Error) throw a;
      return { status: a.status, headers: a.headers ?? {}, body: new TextEncoder().encode(typeof a.body === "string" ? a.body : JSON.stringify(a.body)) };
    },
  };
  return { credentials, calls };
}
const kerror = (code: string, context: Record<string, unknown> = {}) => Object.assign(new Error(`platform refusal ${code}`), { code, context });

describe("the platform sender (credentials.send)", () => {
  // A platform fake that answers like Linear by delegating to the scripted fakeLinear sender.
  function platformOver(data: Parameters<typeof fakeLinear>[0], opts: Parameters<typeof fakeLinear>[1] = {}) {
    const lin = fakeLinear(data, opts);
    const calls: Array<{ role: string; method: string; url: string; headers?: Record<string, string>; body?: string }> = [];
    const credentials: CatchUpCredentials = {
      async send(role, request) {
        calls.push({ role, ...request });
        const r = await lin.sender(JSON.parse(request.body!) as CatchUpRequest);
        return { status: r.status, headers: r.headers, body: new TextEncoder().encode(JSON.stringify(r.body)) };
      },
    };
    return { credentials, calls, lin };
  }

  test("(b) posts each query to the fixed Linear GraphQL URL for the linear-api role, as POST with a { query, variables } body", async () => {
    const { credentials, calls } = platformOver({ issues: [issue(1, iso(NOW - 1000))] });
    const f = fakeTables();
    const r = await runCatchUp({ tables: f.tables, sender: credentialsCatchUpSender(credentials), nowMs: NOW });
    expect(r.status).toBe("complete");
    expect(calls.length).toBeGreaterThan(4);
    for (const c of calls) {
      expect(c.role).toBe("linear-api");
      expect(c.method).toBe("POST");
      expect(c.url).toBe("https://api.linear.app/graphql");
      expect(c.headers).toEqual({ "Content-Type": "application/json" });
      const body = JSON.parse(c.body!) as { query: string; variables: unknown };
      expect(Object.keys(body).sort()).toEqual(["query", "variables"]);
      expect(body.query.trim().startsWith("query")).toBe(true);
      expect(/\b(mutation|subscription)\b/i.test(body.query)).toBe(false);
    }
  });

  test("(g) every call goes to the one URL and no other: nothing but https://api.linear.app/graphql, over the whole sweep", async () => {
    const { credentials, calls } = platformOver({ issues: [issue(1, iso(NOW - 1000)), issue(2, iso(NOW - 2000)), issue(3, iso(NOW - 3000))], comments: [comment(1, iso(NOW - 1000))] });
    await runCatchUp({ tables: fakeTables().tables, sender: credentialsCatchUpSender(credentials), nowMs: NOW });
    expect(calls.length).toBeGreaterThan(5);
    expect(new Set(calls.map((c) => c.url))).toEqual(new Set([LINEAR_GRAPHQL_URL]));
    expect(LINEAR_GRAPHQL_URL).toBe("https://api.linear.app/graphql");
    expect(new Set(calls.map((c) => c.method))).toEqual(new Set(["POST"]));
    expect(calls.every((c) => c.headers !== undefined && !Object.keys(c.headers).some((h) => h.toLowerCase() === "authorization"))).toBe(true);
  });

  test("(f) a full successful sweep through the platform sender writes the ledger rows and the run row as before", async () => {
    const { credentials } = platformOver({ issues: [issue(1, iso(NOW - 1000))], comments: [comment(1, iso(NOW - 1000))] });
    const f = fakeTables();
    const r = await runCatchUp({ tables: f.tables, sender: credentialsCatchUpSender(credentials), nowMs: NOW, newRunId: () => "run1" });
    expect(r).toMatchObject({ status: "complete", counts: { applied: 2 } });
    const events = f.store.get("linear_events") ?? [];
    expect(events.some((e) => e["delivery_id"] === `catch-up:Issue:iss_1:${iso(NOW - 1000)}`)).toBe(true);
    expect(events.some((e) => e["delivery_id"] === `catch-up:Comment:cm_1:${iso(NOW - 1000)}`)).toBe(true);
    expect(events.find((e) => e["delivery_id"] === "catch-up:run1")).toMatchObject({ action: "run" });
    expect((f.store.get("linear_issues") ?? []).length).toBe(1);
  });

  const unbound = (reason: string) => kerror("K9O_CREDENTIAL_ROLE_UNBOUND", { role: "linear-api", reason });
  const unavailable = (reason: string) => kerror("K9O_UPSTREAM_UNAVAILABLE", { role: "linear-api", reason });

  test("(c) K9O_UPSTREAM_UNAVAILABLE with install_oauth_unavailable, reveal_failed or key_rotation_in_progress stops the run cleanly as a retryable refusal", async () => {
    for (const reason of ["install_oauth_unavailable", "reveal_failed", "key_rotation_in_progress"]) {
      const { credentials, calls } = fakeCredentials(() => unavailable(reason));
      const f = fakeTables();
      const r = await runCatchUp({ tables: f.tables, sender: credentialsCatchUpSender(credentials), nowMs: NOW });
      expect(r).toMatchObject({ status: "refused", code: "LINEAR_CREDENTIAL_PATH_UNAVAILABLE", refusal: reason, retryable: true });
      expect((r as { message: string }).message).toContain(reason);
      expect(calls).toHaveLength(1);
      expect(f.writes).toEqual([]);
      expect(f.store.get("linear_events") ?? []).toEqual([]);
    }
  });

  test("(c2) through the schedule handler it is the existing 503 with details.refusal and details.retryable", async () => {
    const f = fakeTables();
    const run = async (e: Error) => {
      const { credentials } = fakeCredentials(() => e);
      const h = makeCatchUpHandler<null>({ tablesFor: () => f.tables, senderFor: () => credentialsCatchUpSender(credentials), nowMs: () => NOW });
      return h({ caller: { kind: "schedule" }, origin: { kind: "system" } }, null);
    };
    const t = await run(unavailable("install_oauth_unavailable"));
    expect(t.status).toBe(503);
    expect(t.body).toMatchObject({ code: "LINEAR_CREDENTIAL_PATH_UNAVAILABLE", details: { refusal: "install_oauth_unavailable", retryable: true } });
    const u = await run(unbound("reauthorization_required"));
    expect(u.status).toBe(503);
    expect(u.body).toMatchObject({ code: "LINEAR_CREDENTIAL_PATH_UNAVAILABLE", details: { refusal: "reauthorization_required", retryable: false } });
    expect(f.writes).toEqual([]);
  });

  test("(d) K9O_CREDENTIAL_ROLE_UNBOUND, for each of its three reasons, is a non-retryable refusal named by the reason and writes nothing", async () => {
    for (const reason of ["not_connected", "reauthorization_required", "revoked_by_vendor"]) {
      const { credentials } = fakeCredentials(() => unbound(reason));
      const f = fakeTables();
      const r = await runCatchUp({ tables: f.tables, sender: credentialsCatchUpSender(credentials), nowMs: NOW });
      expect(r).toMatchObject({ status: "refused", code: "LINEAR_CREDENTIAL_PATH_UNAVAILABLE", refusal: reason, retryable: false });
      expect(f.writes).toEqual([]);
    }
  });

  test("a plausible-but-wrong shape is NOT a refusal: a top-level reason as the code, an unknown reason, the wrong code, or the text only in the message", async () => {
    const wrong: Error[] = [
      kerror("not_connected"),
      kerror("not_connected", { reason: "not_connected" }),
      kerror("install_oauth_unavailable"),
      kerror("K9O_CONSENT_REQUIRED"),
      unbound("something_else"),
      unavailable("core_link_unavailable"),
      kerror("K9O_CREDENTIAL_SHAPE_MISMATCH", { reason: "not_connected" }),
      kerror("K9O_EXTENSION_PERMISSION_DENIED", { reason: "install_oauth_unavailable" }),
      Object.assign(new Error("install_oauth_unavailable not_connected"), { code: "K9O_UPSTREAM_UNAVAILABLE", context: {} }),
    ];
    for (const e of wrong) {
      const { credentials } = fakeCredentials(() => e);
      const f = fakeTables();
      await expect(runCatchUp({ tables: f.tables, sender: credentialsCatchUpSender(credentials), nowMs: NOW })).rejects.toBe(e);
      expect(f.writes).toEqual([]);
    }
  });

  test("a refusal part-way through keeps the saved progress and records no run row", async () => {
    const lin = fakeLinear({ issues: [issue(1, iso(NOW - 1000)), issue(2, iso(NOW - 2000)), issue(3, iso(NOW - 3000))] });
    const credentials: CatchUpCredentials = {
      async send(_role, request) {
        const q = JSON.parse(request.body!) as CatchUpRequest;
        if (q.query.includes("CatchUpComment")) throw kerror("K9O_UPSTREAM_UNAVAILABLE", { role: "linear-api", reason: "install_oauth_unavailable" });
        const r = await lin.sender(q);
        return { status: r.status, headers: r.headers, body: new TextEncoder().encode(JSON.stringify(r.body)) };
      },
    };
    const f = fakeTables();
    const r = await runCatchUp({ tables: f.tables, sender: credentialsCatchUpSender(credentials), nowMs: NOW });
    expect(r.status).toBe("refused");
    expect((f.store.get("linear_events") ?? []).some((e) => e["action"] === "run")).toBe(false);
  });

  test("any other platform error propagates unchanged (never swallowed as a refusal)", async () => {
    const boom = kerror("K9O_EXTENSION_PERMISSION_DENIED", { domain: "egress" });
    const { credentials } = fakeCredentials(() => boom);
    await expect(runCatchUp({ tables: fakeTables().tables, sender: credentialsCatchUpSender(credentials), nowMs: NOW })).rejects.toBe(boom);
  });

  test("(e) a 429 from Linear through the platform still stops with the not-before time, and the next run defers", async () => {
    const { credentials } = platformOver({ issues: [issue(1, iso(NOW - 1000))] }, { limitOnCall: 2, headers: { "Retry-After": "120" } });
    const f = fakeTables();
    const sender = credentialsCatchUpSender(credentials);
    const r = await runCatchUp({ tables: f.tables, sender, nowMs: NOW });
    expect(r).toMatchObject({ status: "rate_limited", retry_not_before: iso(NOW + 120_000) });
    expect((f.store.get("linear_events") ?? []).some((e) => e["action"] === "run" && (e["payload"] as Row)["outcome"] === "rate_limited")).toBe(true);
    expect(await runCatchUp({ tables: f.tables, sender, nowMs: NOW + 1000 })).toMatchObject({ status: "deferred" });
  });

  test("the function wires the sender per dispatch from the request client, not at module scope", async () => {
    const src = await Bun.file(new URL("../function/main.ts", import.meta.url)).text();
    expect(src).toContain("senderFor: (ctx) =>");
    expect(src).toContain("credentialsCatchUpSender(");
    expect(src).not.toContain("senderFor: () => undefined");
    expect(src).toMatch(/credentialsCatchUpSender\(\s*createExtensionClient\(\{\s*context: \{ \.\.\.ctx\.client/);
  });
});

describe("catch-up install settings (settings.ts)", () => {
  test("resolve: every missing or out-of-bounds key takes its default, and nothing throws", () => {
    const d = { enabled: true, firstRunLookbackMs: 24 * 3600_000, overlapMs: 3600_000, maxPages: 20, maxEntities: 1000 };
    for (const raw of [undefined, null, 5, "x", [], {}, { catch_up_max_pages_per_run: 0 }, { catch_up_max_pages_per_run: 21 }, { catch_up_max_pages_per_run: 2.5 }, { catch_up_max_pages_per_run: "3" }, { catch_up_enabled: "no" }]) {
      expect([raw, resolveCatchUpSettings(raw)]).toEqual([raw, d]);
    }
    expect(resolveCatchUpSettings({ catch_up_enabled: false, catch_up_first_run_lookback_hours: 168, catch_up_overlap_minutes: 5, catch_up_max_pages_per_run: 1, catch_up_max_entities_per_run: 50 }))
      .toEqual({ enabled: false, firstRunLookbackMs: 168 * 3600_000, overlapMs: 5 * 60_000, maxPages: 1, maxEntities: 50 });
  });

  test("the declaration: bounds and defaults agree with the resolver; the four that widen the read are protected, the overlap is not; no string or object keys", () => {
    const decl = (linearManifest.install_config ?? []).filter((k) => k.key !== "enabled_event_types" && k.key !== "outbound_api_rate_limit_per_minute");
    expect(decl.map((k) => k.key).sort()).toEqual(["catch_up_enabled", "catch_up_first_run_lookback_hours", "catch_up_max_entities_per_run", "catch_up_max_pages_per_run", "catch_up_overlap_minutes", "retention_days"]);
    for (const k of decl) {
      expect(["boolean", "integer"]).toContain(k.type);
      expect(k.key).toMatch(/^[a-z][a-z0-9_]*$/);
      if (k.type === "integer") { expect(k.default as number).toBeGreaterThanOrEqual(k.min!); expect(k.default as number).toBeLessThanOrEqual(k.max!); }
    }
    expect(decl.filter((k) => k.protected === true).map((k) => k.key).sort()).toEqual(["catch_up_enabled", "catch_up_first_run_lookback_hours", "catch_up_max_entities_per_run", "catch_up_max_pages_per_run", "retention_days"]);
    // Every default is what the resolver gives for an empty map.
    expect(resolveCatchUpSettings({})).toEqual({ enabled: true, firstRunLookbackMs: 24 * 3600_000, overlapMs: 3600_000, maxPages: 20, maxEntities: 1000 });
    expect(Object.fromEntries(decl.filter((k) => k.key !== "retention_days").map((k) => [k.key, k.default]))).toEqual({ catch_up_enabled: true, catch_up_first_run_lookback_hours: 24, catch_up_overlap_minutes: 60, catch_up_max_pages_per_run: 20, catch_up_max_entities_per_run: 1000 });
  });

  test("disabled: the handler answers 200 disabled, calls Linear never and writes nothing", async () => {
    const f = fakeTables(); const lin = fakeLinear({ issues: [issue(1, iso(NOW - 60_000))] });
    const h = makeCatchUpHandler<null>({ tablesFor: () => f.tables, senderFor: () => lin.sender, configFor: async () => ({ catch_up_enabled: false }), nowMs: () => NOW });
    const res = await h({ caller: { kind: "schedule" } }, null);
    expect([res.status, res.body]).toEqual([200, { status: "disabled" }]);
    expect(lin.calls).toEqual([]); expect(f.writes).toEqual([]);
  });

  test("the first-run look-back and the overlap are read: the request's `gte` moves with them", async () => {
    const since = async (cfg: unknown) => {
      const f = fakeTables(); const lin = fakeLinear({});
      const h = makeCatchUpHandler<null>({ tablesFor: () => f.tables, senderFor: () => lin.sender, configFor: async () => cfg, nowMs: () => NOW });
      await h({ caller: { kind: "schedule" } }, null);
      return Date.parse(/gte: "([^"]+)"/.exec(lin.calls.find((c) => c.query.includes("gte:"))!.query)![1]!);
    };
    expect(await since(undefined)).toBe(NOW - 24 * 3600_000 - 3600_000);
    expect(await since({ catch_up_first_run_lookback_hours: 2, catch_up_overlap_minutes: 10 })).toBe(NOW - 2 * 3600_000 - 10 * 60_000);
  });

  test("a read that fails is the defaults, not a refusal", async () => {
    const f = fakeTables(); const lin = fakeLinear({});
    const h = makeCatchUpHandler<null>({ tablesFor: () => f.tables, senderFor: () => lin.sender, configFor: async () => { throw new Error("boom"); }, nowMs: () => NOW });
    expect((await h({ caller: { kind: "schedule" } }, null)).status).toBe(200);
  });

  test("the page and entity caps are read: a run at maxPages 1 stops partial", async () => {
    const f = fakeTables(); const lin = fakeLinear({ issues: [1, 2, 3, 4].map((n) => issue(n, iso(NOW - n * 60_000))) });
    const h = makeCatchUpHandler<null>({ tablesFor: () => f.tables, senderFor: () => lin.sender, configFor: async () => ({ catch_up_max_pages_per_run: 1 }), nowMs: () => NOW });
    expect((await h({ caller: { kind: "schedule" } }, null)).body).toMatchObject({ status: "partial" });
  });
});

describe("catch-up against Linear's real schema (staging 400, 2026-11-22)", () => {
  test("the comment page asks for editedAt, never a field Comment does not have", () => {
    const q = buildPageQuery(2, "2026-11-20T00:00:00.000Z");
    expect(q).toContain("editedAt");
    expect(q).not.toMatch(/\bedited\b/);
  });

  test("a comment's `edited` is derived from editedAt", async () => {
    const f = fakeTables();
    const c = (n: number, editedAt: string | null) => ({ ...issue(n, iso(NOW - n * 60_000)), editedAt });
    const lin = fakeLinear({ comments: [c(1, "2026-11-20T11:00:00.000Z"), c(2, null)] });
    await runCatchUp({ tables: f.tables, sender: lin.sender, nowMs: NOW });
    const rows = (f.store.get("linear_comments") ?? []).map((r) => r["edited"]);
    expect(rows.sort()).toEqual([false, true]);
  });

  test("a 400 carries Linear's first validation message, bounded, into the failure", async () => {
    const f = fakeTables();
    const sender: CatchUpSender = async (req) =>
      req.query.includes("CatchUpOrganization") ? ok({ organization: { id: "org_1" } })
        : { status: 400, headers: {}, body: { errors: [{ message: 'Cannot query field "edited" on type "Comment".' + " x".repeat(300) }] } };
    const r = await runCatchUp({ tables: f.tables, sender, nowMs: NOW });
    expect(r).toMatchObject({ status: "failed", code: "LINEAR_UPSTREAM_ERROR" });
    const msg = (r as { message: string }).message;
    expect(msg).toContain('Cannot query field "edited"');
    expect(msg.length).toBeLessThan(260);
  });
});

describe("one-off migration of the old camelCase state keys", () => {
  const SINCE = "2026-11-19T00:00:00.000Z";
  const oldRow = (payload: Record<string, unknown>): Row => ({ delivery_id: STATE_ID, event_type: "CatchUp", action: "state", organization_id: "org_1", payload, received_at: "2026-11-20T10:00:00.000Z" });
  const sinceOf = (q: string) => /gte: "([^"]+)"/.exec(q)![1];

  test("(a) a mid-sweep row with retryNotBefore moves all five keys to snake_case and is written back once", async () => {
    const f = fakeTables({ linear_events: [oldRow({
      type: "CatchUp", runId: "old-run", organizationId: "org_1", watermark: null,
      sweep: { since: SINCE, kindIndex: 1, after: "7", maxUpdated: "2026-11-19T05:00:00.000Z", startedAt: "2026-11-20T09:00:00.000Z" },
      retryNotBefore: iso(NOW + 120_000),
    })] });
    const lin = fakeLinear({});
    const r = await runCatchUp({ tables: f.tables, sender: lin.sender, nowMs: NOW });
    expect(r).toEqual({ status: "deferred", retry_not_before: iso(NOW + 120_000) });
    expect(lin.calls.length).toBe(0);
    const writes = f.writes.filter((w) => w.row["delivery_id"] === STATE_ID);
    expect(writes.length).toBe(1);
    const p = statePayload(f);
    expect(p["run_id"]).toBe("old-run");
    expect(p["retry_not_before"]).toBe(iso(NOW + 120_000));
    expect(p["sweep"]).toEqual({ since: SINCE, kind_index: 1, after: "7", max_updated: "2026-11-19T05:00:00.000Z", started_at: "2026-11-20T09:00:00.000Z" });
    for (const k of ["runId", "retryNotBefore"]) expect(k in p).toBe(false);
    for (const k of ["kindIndex", "maxUpdated", "startedAt"]) expect(k in p["sweep"]).toBe(false);
    // a second run reads the snake_case row and writes nothing extra on load
    const before = f.writes.length;
    await runCatchUp({ tables: f.tables, sender: lin.sender, nowMs: NOW });
    expect(f.writes.length).toBe(before);
  });

  test("(b) an old row taken mid-sweep during the first sweep (watermark null) resumes at the same kind and cursor, with the same since", async () => {
    const f = fakeTables({ linear_events: [oldRow({
      type: "CatchUp", runId: "old-run", organizationId: "org_1", watermark: null,
      sweep: { since: SINCE, kindIndex: 0, after: "2", maxUpdated: null, startedAt: "2026-11-20T09:00:00.000Z" },
      retryNotBefore: null,
    })] });
    const lin = fakeLinear({ issues: [1, 2, 3].map((n) => issue(n, iso(NOW - n * 60_000))) });
    const r = await runCatchUp({ tables: f.tables, sender: lin.sender, nowMs: NOW });
    expect(r.status).toBe("complete");
    const first = lin.calls[0]!;
    expect(first.query).toContain("issues(first");
    expect(first.variables["after"]).toBe("2");
    expect(Date.parse(sinceOf(first.query)!)).toBeLessThanOrEqual(Date.parse(SINCE));
    expect(sinceOf(first.query)).toBe(SINCE);
  });

  test("(c) an old row with only retryNotBefore still defers calls", async () => {
    const f = fakeTables({ linear_events: [oldRow({ organizationId: "org_1", watermark: "2026-11-19T00:00:00.000Z", sweep: null, retryNotBefore: iso(NOW + 60_000) })] });
    const lin = fakeLinear({});
    const r = await runCatchUp({ tables: f.tables, sender: lin.sender, nowMs: NOW });
    expect(r).toEqual({ status: "deferred", retry_not_before: iso(NOW + 60_000) });
    expect(lin.calls.length).toBe(0);
    expect(statePayload(f)["retry_not_before"]).toBe(iso(NOW + 60_000));
    expect("retryNotBefore" in statePayload(f)).toBe(false);
  });

  test("(d) a row with neither spelling is no state: the sweep starts fresh and nothing is migrated", async () => {
    const f = fakeTables({ linear_events: [oldRow({ organizationId: "org_1", watermark: null, sweep: { since: SINCE }, extra: 1 })] });
    const lin = fakeLinear({});
    const r = await runCatchUp({ tables: f.tables, sender: lin.sender, nowMs: NOW });
    expect(r.status).toBe("complete");
    // the half-formed sweep (no kind index in either spelling) is dropped, so since is the first-run look-back, not SINCE
    expect(sinceOf(lin.calls[0]!.query)).toBe(iso(NOW - FIRST_RUN_LOOKBACK_MS - OVERLAP_MS));
  });
});
