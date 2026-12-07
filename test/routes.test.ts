/**
 * k9o-linear: the outbound routes, through the real `k9o.bff` namespace (what the invoke server dispatches a `bff` frame into).
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createExtensionClient, type BffRequest, type DispatchContext } from "@k9o/extension-runtime";
import { manifest } from "../manifest.ts";
import { registerBff } from "../src/bff.ts";
import { credentialsFetch } from "../src/credentials.ts";
import { CAPS, CREATE_COMMENT_DOCUMENT, CREATE_ISSUE_DOCUMENT, LINEAR_GRAPHQL_API } from "../src/outbound.ts";
import { ROUTES, registerRoutes, type RouteDeps } from "../src/routes.ts";
import { parseSettings, type InstallSettings } from "../src/settings.ts";

const NOW = Date.parse("2026-11-26T12:00:30.000Z");
const BUCKET = Math.floor(NOW / 60_000);
const ctx: DispatchContext = { kind: "bff", client: {} };
const ADMIN = { sub: "usr_1", roles: ["PROJECT_ADMIN"], org_id: "o", project_id: "p", request_id: "r" };
const SETTINGS: InstallSettings = { enabledEventTypes: ["Issue"], outboundApiRateLimitPerMinute: 60 };

const TEAM = "11111111-2222-3333-4444-555555555555";
const ISSUE = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const NEW_ID = "99999999-8888-7777-6666-555555555555";

type Sent = { url: string; init: { method: string; headers?: Record<string, string>; body?: string } };
const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

class KErr extends Error {
  constructor(readonly code: string, readonly context: Record<string, unknown> = {}) {
    super(code);
  }
}

function fakeTables(opts: { failQuery?: boolean; failUpsert?: boolean } = {}) {
  const store = new Map<number, number>();
  const log: string[] = [];
  return {
    store,
    log,
    tables: {
      async query(_t: string, f?: Record<string, unknown>) {
        log.push("query");
        if (opts.failQuery) throw new Error("db down");
        const b = Number(f?.["minute_bucket"]);
        return { rows: store.has(b) ? [{ minute_bucket: b, count: store.get(b) }] : [] };
      },
      async upsert(_t: string, row: Record<string, unknown>) {
        log.push("upsert");
        if (opts.failUpsert) throw new Error("db down");
        store.set(Number(row["minute_bucket"]), Number(row["count"]));
        return { rowCount: 1 };
      },
      async delete(_t: string, f: Record<string, unknown>) {
        log.push("delete");
        store.delete(Number(f["minute_bucket"]));
        return {};
      },
    },
  };
}

function mount(answers: Array<Response | Error> = [json(200, {})], o: { settings?: InstallSettings | undefined; tables?: ReturnType<typeof fakeTables> } = {}) {
  const sent: Sent[] = [];
  let i = 0;
  const fetch = async (url: string, init: Sent["init"]): Promise<Response> => {
    sent.push({ url, init });
    const a = answers[Math.min(i++, answers.length - 1)]!;
    if (a instanceof Error) throw a;
    return a.clone();
  };
  const t = o.tables ?? fakeTables();
  const settings = "settings" in o ? o.settings : SETTINGS;
  const deps: RouteDeps = { fetch, tables: t.tables, settings: { read: async () => settings }, nowMs: () => NOW };
  const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
  registerRoutes(bff, ROUTES, () => deps);
  return { bff, sent, deps, t };
}
type M = ReturnType<typeof mount>;

async function call(m: M, method: string, path: string, body: unknown = null, opts: { params?: Record<string, string>; operator?: BffRequest["operator"] | null } = {}) {
  const operator = opts.operator === undefined ? ADMIN : opts.operator;
  const req: BffRequest = { path, params: opts.params ?? {}, method, query: {}, headers: {}, body, ...(operator !== null ? { operator } : {}) };
  return m.bff.dispatch(req, ctx);
}
const errCode = (r: { body?: unknown }): string => (r.body as { error: { code: string } }).error.code;
const sentBody = (m: M, n = 0) => JSON.parse(m.sent[n]!.init.body!) as { query: string; variables: Record<string, unknown> };

const created = (extra: Record<string, unknown> = {}) =>
  json(200, { data: { issueCreate: { success: true, issue: { id: NEW_ID, identifier: "ENG-42", url: "https://linear.app/acme/issue/ENG-42/t", title: "SECRET TITLE", ...extra } } } });
const commented = () => json(200, { data: { commentCreate: { success: true, comment: { id: NEW_ID, url: "https://linear.app/acme/issue/ENG-42#comment-1", body: "SECRET BODY" } } } });

const CASES: Array<{ name: string; method: string; path: string; params?: Record<string, string>; body: unknown; gh: () => Response; document: string; variables: unknown; answer: unknown }> = [
  {
    name: "issues.create", method: "POST", path: "/issues",
    body: { team_id: TEAM, title: "T", description: "D", priority: 2 },
    gh: created, document: CREATE_ISSUE_DOCUMENT,
    variables: { input: { teamId: TEAM, title: "T", description: "D", priority: 2 } },
    answer: { id: NEW_ID, identifier: "ENG-42", url: "https://linear.app/acme/issue/ENG-42/t" },
  },
  {
    name: "comments.create", method: "POST", path: "/issues/:issue_id/comments", params: { issue_id: ISSUE },
    body: { body: "hello" },
    gh: commented, document: CREATE_COMMENT_DOCUMENT,
    variables: { input: { issueId: ISSUE, body: "hello" } },
    answer: { id: NEW_ID, url: "https://linear.app/acme/issue/ENG-42#comment-1" },
  },
];

describe("the declared routes, openapi and the route table are one list", () => {
  const eps = (manifest.external_endpoints ?? []) as unknown as Array<{ method: string; path: string; auth: string; min_role?: string }>;
  const table = ROUTES.map((r) => `${r.method} ${r.path}`).sort();

  test("the manifest's endpoints are the schedules, the status route and exactly the ROUTES table", () => {
    expect(eps.map((e) => `${e.method} ${e.path}`).sort()).toEqual(["POST /schedules/catch-up", "POST /schedules/ledger-purge", "GET /sync/status", ...table].sort());
    expect(table).toEqual(["POST /issues", "POST /issues/:issue_id/comments"].sort());
  });

  test("openapi.yaml documents the same operations: the table, the schedules, the status route and the webhook path", () => {
    const text = readFileSync(new URL("../openapi.yaml", import.meta.url), "utf8");
    const ops: string[] = [];
    let path = "";
    for (const line of text.split("\n")) {
      const p = /^ {2}(\/[^:]*):\s*$/.exec(line);
      if (p) path = p[1]!.replace(/\{(\w+)\}/g, ":$1");
      const m = /^ {4}(get|post|put|patch|delete):\s*$/.exec(line);
      if (m && path !== "") ops.push(`${m[1]!.toUpperCase()} ${path}`);
    }
    expect(ops.sort()).toEqual([...table, "POST /schedules/catch-up", "POST /schedules/ledger-purge", "GET /sync/status", "POST /linear"].sort());
  });

  test("the outbound routes are operator-jwt and PROJECT_ADMIN, on no webhook path", () => {
    for (const r of ROUTES) {
      const e = eps.find((x) => x.method === r.method && x.path === r.path);
      expect([r.path, e?.auth, e?.min_role]).toEqual([r.path, "operator-jwt", "PROJECT_ADMIN"]);
      expect(r.path.startsWith("/webhooks")).toBe(false);
    }
  });

  test("the bff registers exactly the declared paths", () => {
    const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
    registerBff(bff, "linear");
    registerRoutes(bff, ROUTES, () => mount().deps);
    const served = [...bff.registeredPaths()].sort();
    // The two schedule paths are registered by function/main.ts, not here.
    expect(served).toEqual([...new Set(eps.map((e) => e.path))].filter((p) => !p.startsWith("/schedules/")).sort());
  });

  test("the function registers the routes with the production wiring and the settings-gated ingest", () => {
    const main = readFileSync(new URL("../function/main.ts", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(main).toContain("registerBff(");
    expect(main).toMatch(/registerRoutes\(\s*registry\.bff,\s*ROUTES,\s*makeDepsFor\(/);
    expect(main).toContain("ingestWithSettings(");
    expect(main).not.toMatch(/\bingestDelivery\(/);
    expect(main).not.toContain("configFor: async () => undefined");
  });

  test("the manifest names the role with exactly the three scopes, the grant and the install settings, and no feature flag", () => {
    expect((manifest.requires ?? []).map((r) => [r.role, r.issuer, r.destination_hosts, r.oauth?.scopes])).toEqual([
      ["linear-api", "linear", ["api.linear.app"], ["read", "issues:create", "comments:create"]],
    ]);
    expect(manifest.permissions.some((p) => p.domain === "egress" && p.action === "authenticated_send" && JSON.stringify(p.qualifier) === JSON.stringify(["linear-api"]))).toBe(true);
    expect((manifest as { feature_flags?: unknown }).feature_flags).toBeUndefined();
    expect(manifest.version).toBe("1.4.4");
  });
});

describe("every route needs an operator with an admin role", () => {
  test("no operator is 401, an operator without the role is 403; nothing is sent or counted", async () => {
    for (const c of CASES) {
      const m = mount();
      const anon = await call(m, c.method, c.path, c.body, { params: c.params ?? {}, operator: null });
      expect([c.name, anon.status, errCode(anon)]).toEqual([c.name, 401, "OPERATOR_REQUIRED"]);
      for (const roles of [[], ["PROJECT_VIEWER"], ["PROJECT_MEMBER", "PROJECT_EDITOR"]]) {
        const low = await call(m, c.method, c.path, c.body, { params: c.params ?? {}, operator: { ...ADMIN, roles } });
        expect([c.name, low.status, errCode(low)]).toEqual([c.name, 403, "FORBIDDEN"]);
      }
      expect(m.sent.length).toBe(0);
      expect(m.t.log.length).toBe(0);
    }
  });

  test("PROJECT_ADMIN, ORG_ADMIN and ORG_OWNER pass the check", async () => {
    for (const roles of [["PROJECT_ADMIN"], ["ORG_ADMIN"], ["ORG_OWNER"]]) {
      const m = mount([created()]);
      expect((await call(m, "POST", "/issues", { team_id: TEAM, title: "T" }, { operator: { ...ADMIN, roles } })).status).toBe(201);
    }
  });

  test("a method a path does not serve is 405", async () => {
    expect((await call(mount(), "GET", "/issues")).status).toBe(405);
  });

  test("a body over 1 MiB is 413 before anything is sent", async () => {
    const m = mount();
    const r = await call(m, "POST", "/issues", { team_id: TEAM, title: "T", description: "x".repeat(1024 * 1024 + 1) });
    expect([r.status, errCode(r)]).toEqual([413, "REQUEST_TOO_LARGE"]);
    expect(m.sent.length).toBe(0);
  });
});

describe("one Linear call per route: a fixed document, the values only in variables, an allowlisted answer", () => {
  for (const c of CASES) {
    test(`${c.method} ${c.path}`, async () => {
      const m = mount([c.gh()]);
      const r = await call(m, c.method, c.path, c.body, { params: c.params ?? {} });
      expect(r.status).toBe(201);
      expect(m.sent.length).toBe(1);
      expect(m.sent[0]?.url).toBe(LINEAR_GRAPHQL_API);
      expect(m.sent[0]?.init.method).toBe("POST");
      expect(Object.keys(m.sent[0]?.init.headers ?? {}).map((k) => k.toLowerCase())).not.toContain("authorization");
      const b = sentBody(m);
      expect(b.query).toBe(c.document);
      expect(b.variables).toEqual(c.variables as Record<string, unknown>);
      expect(Object.keys(b).sort()).toEqual(["query", "variables"]);
      expect(r.body).toEqual(c.answer);
      expect(JSON.stringify(r.body)).not.toContain("SECRET");
    });
  }

  test("no request value reaches the document text", async () => {
    const m = mount([created()]);
    await call(m, "POST", "/issues", { team_id: TEAM, title: "} mutation X { issueDelete(id: \"a\") { success } } #" });
    expect(sentBody(m).query).toBe(CREATE_ISSUE_DOCUMENT);
  });

  test("the answer drops an id, identifier or address of an unexpected form instead of passing it on", async () => {
    const r = await call(mount([created({ id: "x", identifier: "bad id", url: "https://evil.example/x" })]), "POST", "/issues", { team_id: TEAM, title: "T" });
    expect(r.body).toEqual({});
  });

  test("body fields outside the list are ignored: assignee, project, labels, due date, host, url, a setting name or an operation name", async () => {
    const m = mount([created()]);
    await call(m, "POST", "/issues", {
      team_id: TEAM, title: "T", assigneeId: TEAM, projectId: TEAM, labelIds: [TEAM], dueDate: "2026-01-01", estimate: 3, stateId: TEAM,
      host: "evil.example", url: "https://evil.example/graphql", query: "mutation { issueDelete }", variables: { x: 1 }, operationName: "X",
      outbound_api_rate_limit_per_minute: -1, enabled_event_types: ["Cycle"], graphql_passthrough_enabled: true,
    });
    expect(m.sent[0]?.url).toBe(LINEAR_GRAPHQL_API);
    expect(sentBody(m)).toEqual({ query: CREATE_ISSUE_DOCUMENT, variables: { input: { teamId: TEAM, title: "T" } } });
  });

  test("a comment's parentId is ignored", async () => {
    const m = mount([commented()]);
    await call(m, "POST", "/issues/:issue_id/comments", { body: "hi", parentId: TEAM, issueId: TEAM }, { params: { issue_id: ISSUE } });
    expect(sentBody(m).variables).toEqual({ input: { issueId: ISSUE, body: "hi" } });
  });
});

describe("request checks", () => {
  const bad = async (method: string, path: string, body: unknown, params: Record<string, string> = {}) => {
    const m = mount([created()]);
    const r = await call(m, method, path, body, { params });
    return { r, m };
  };

  test("team_id must be a lower-case UUID", async () => {
    for (const teamId of ["", "x", "ENG", "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE", `${TEAM}0`, ".", "..", ".hidden", "a/b", 5, null, undefined]) {
      const { r, m } = await bad("POST", "/issues", { team_id: teamId, title: "T" });
      expect([String(teamId), r.status]).toEqual([String(teamId), 400]);
      expect(m.sent.length).toBe(0);
    }
  });

  test("the issue id segment must be a lower-case UUID: a dot, two dots, a leading dot or a path is refused before any call", async () => {
    for (const issueId of [".", "..", ".hidden", "..x", "a/b", "../x", "%2e%2e", "123", ISSUE.toUpperCase(), `${ISSUE}x`, ""]) {
      const { r, m } = await bad("POST", "/issues/:issue_id/comments", { body: "hi" }, { issue_id: issueId });
      expect([issueId, r.status, m.sent.length, m.t.log.length]).toEqual([issueId, 400, 0, 0]);
    }
  });

  test("a title over 255, a description or comment over 65536 and a missing or blank title are refused", async () => {
    expect((await bad("POST", "/issues", { team_id: TEAM, title: "x".repeat(256) })).r.status).toBe(400);
    expect((await bad("POST", "/issues", { team_id: TEAM, title: "x".repeat(255) })).r.status).toBe(201);
    expect((await bad("POST", "/issues", { team_id: TEAM, title: "T", description: "x".repeat(CAPS.description + 1) })).r.status).toBe(400);
    expect((await bad("POST", "/issues", { team_id: TEAM, title: "T", description: "x".repeat(CAPS.description) })).r.status).toBe(201);
    expect((await bad("POST", "/issues", { team_id: TEAM, title: "T", description: "" })).r.status).toBe(400);
    expect((await bad("POST", "/issues", { team_id: TEAM })).r.status).toBe(400);
    expect((await bad("POST", "/issues", { team_id: TEAM, title: "   " })).r.status).toBe(400);
    expect((await bad("POST", "/issues", { team_id: TEAM, title: 5 })).r.status).toBe(400);
    expect((await bad("POST", "/issues", null)).r.status).toBe(400);
    expect((await bad("POST", "/issues", [])).r.status).toBe(400);
    expect((await bad("POST", "/issues/:issue_id/comments", { body: "x".repeat(CAPS.comment + 1) }, { issue_id: ISSUE })).r.status).toBe(400);
    expect((await bad("POST", "/issues/:issue_id/comments", {}, { issue_id: ISSUE })).r.status).toBe(400);
    expect((await bad("POST", "/issues/:issue_id/comments", { body: "" }, { issue_id: ISSUE })).r.status).toBe(400);
  });

  test("priority is a whole number from 0 to 4", async () => {
    for (const priority of [-1, 5, 1.5, "2", null, true]) expect([priority, (await bad("POST", "/issues", { team_id: TEAM, title: "T", priority })).r.status]).toEqual([priority, 400]);
    for (const priority of [0, 1, 2, 3, 4]) expect((await bad("POST", "/issues", { team_id: TEAM, title: "T", priority })).r.status).toBe(201);
  });

  test("lengths are counted in characters, not bytes", async () => {
    expect((await bad("POST", "/issues", { team_id: TEAM, title: "é".repeat(255) })).r.status).toBe(201);
    expect((await bad("POST", "/issues", { team_id: TEAM, title: "😀".repeat(256) })).r.status).toBe(400);
  });
});

describe("Linear answers and the unbound connection", () => {
  const issue = { team_id: TEAM, title: "T" };

  test("429 and a GraphQL RATELIMITED code (on a 400 or a 200) are 503 LINEAR_API_RATE_LIMITED, with no Retry-After passed on", async () => {
    const limited = { errors: [{ message: "SECRET detail", extensions: { code: "RATELIMITED" } }] };
    for (const gh of [json(429, {}, { "x-ratelimit-reset": "123", "retry-after": "5" }), json(400, limited), json(200, limited)]) {
      const r = await call(mount([gh]), "POST", "/issues", issue);
      expect([r.status, errCode(r)]).toEqual([503, "LINEAR_API_RATE_LIMITED"]);
      expect(JSON.stringify(r.body)).not.toMatch(/SECRET|123|retry/i);
    }
  });

  test("GraphQL errors on a 200, or a 400, are 400 LINEAR_GRAPHQL_QUERY_INVALID with fixed text", async () => {
    const err = { errors: [{ message: "SECRET detail", extensions: { code: "INVALID_INPUT" } }] };
    for (const gh of [json(200, err), json(400, err), json(400, {})]) {
      const r = await call(mount([gh]), "POST", "/issues", issue);
      expect([r.status, errCode(r)]).toEqual([400, "LINEAR_GRAPHQL_QUERY_INVALID"]);
      expect(JSON.stringify(r.body)).not.toContain("SECRET");
    }
  });

  test("a not-found answer is 404 LINEAR_ISSUE_NOT_FOUND", async () => {
    for (const gh of [json(404, {}), json(200, { errors: [{ message: "x", extensions: { code: "NOT_FOUND" } }] }), json(400, { errors: [{ message: "Entity not found: Issue", extensions: { type: "invalid input" } }] })]) {
      const r = await call(mount([gh]), "POST", "/issues/:issue_id/comments", { body: "hi" }, { params: { issue_id: ISSUE } });
      expect([r.status, errCode(r)]).toEqual([404, "LINEAR_ISSUE_NOT_FOUND"]);
    }
  });

  test("401, 403, 5xx and an unreadable 2xx are 502 with the status only, and nothing is retried", async () => {
    for (const status of [401, 403, 500, 502, 503]) {
      const m = mount([json(status, { errors: [{ message: "SECRET detail" }] })]);
      const r = await call(m, "POST", "/issues", issue);
      expect([status, r.status, errCode(r)]).toEqual([status, 502, "K9O_UPSTREAM_UNAVAILABLE"]);
      expect(JSON.stringify(r.body)).not.toContain("SECRET");
      expect((r.body as { error: { context: unknown } }).error.context).toEqual({ status });
      expect(m.sent.length).toBe(1);
    }
    for (const gh of [new Response("not json", { status: 200 }), json(200, {}), json(200, { data: null }), json(200, { data: { issueCreate: { success: false } } }), json(200, [])]) {
      const r = await call(mount([gh]), "POST", "/issues", issue);
      expect([r.status, errCode(r)]).toEqual([502, "K9O_UPSTREAM_UNAVAILABLE"]);
    }
    const thrown = mount([new Error("socket SECRET")]);
    const r = await call(thrown, "POST", "/issues", issue);
    expect([r.status, errCode(r)]).toEqual([502, "K9O_UPSTREAM_UNAVAILABLE"]);
    expect(JSON.stringify(r.body)).not.toContain("SECRET");
    expect(thrown.sent.length).toBe(1);
  });

  test("an answer over 1 MB is refused", async () => {
    const big = JSON.stringify({ data: { issueCreate: { success: true, issue: { id: NEW_ID, pad: "x".repeat(1024 * 1024) } } } });
    const r = await call(mount([new Response(big, { status: 200 })]), "POST", "/issues", issue);
    expect(r.status).toBe(502);
  });

  test("any other core refusal, including an undeclared role, is an upstream failure, not the unbound answer", async () => {
    for (const code of ["K9O_CREDENTIAL_ROLE_UNDECLARED", "K9O_STATE_CONFLICT"]) {
      const r = await call(mount([new KErr(code, { reason: "credential_not_bound" })]), "POST", "/issues", issue);
      expect([code, r.status, errCode(r)]).toEqual([code, 502, "K9O_UPSTREAM_UNAVAILABLE"]);
    }
  });

  test("an unbound role (core refuses the send) is core's K9O_CREDENTIAL_ROLE_UNBOUND, answered 409 K9O_STATE_CONFLICT credential_not_bound, one attempt, no retry", async () => {
    for (const c of CASES) {
      const m = mount([new KErr("K9O_CREDENTIAL_ROLE_UNBOUND", { role: "linear-api" })]);
      const r = await call(m, c.method, c.path, c.body, { params: c.params ?? {} });
      expect([c.name, r.status, errCode(r)]).toEqual([c.name, 409, "K9O_STATE_CONFLICT"]);
      expect((r.body as { error: { context: unknown } }).error.context).toEqual({ reason: "credential_not_bound" });
      expect(m.sent.length).toBe(1);
    }
  });

  test("through credentialsFetch: the role is linear-api, no credential header is added, and core's refusal reaches the route", async () => {
    const seen: Array<{ role: string; req: { method: string; url: string; headers?: Record<string, string> } }> = [];
    const send = credentialsFetch({
      send: async (role, req) => {
        seen.push({ role, req });
        throw new KErr("K9O_CREDENTIAL_ROLE_UNBOUND", { role: "linear-api" });
      },
    });
    const m = mount();
    m.deps.fetch = send;
    const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
    registerRoutes(bff, ROUTES, () => m.deps);
    const r = await bff.dispatch({ path: "/issues", params: {}, method: "POST", query: {}, headers: {}, body: issue, operator: ADMIN }, ctx);
    expect(r.status).toBe(409);
    expect(seen.length).toBe(1);
    expect(seen[0]?.role).toBe("linear-api");
    expect(seen[0]?.req.url).toBe(LINEAR_GRAPHQL_API);
    expect(Object.keys(seen[0]!.req.headers ?? {}).map((k) => k.toLowerCase())).not.toContain("authorization");
  });

  test("credentialsFetch hands the answer back as a Response", async () => {
    const f = credentialsFetch({ send: async () => ({ status: 200, headers: { "content-type": "application/json" }, body: new TextEncoder().encode('{"data":{}}') }) });
    const res = await f(LINEAR_GRAPHQL_API, { method: "POST", body: "{}" });
    expect([res.status, await res.json()]).toEqual([200, { data: {} }]);
  });
});

describe("settings are read per call and fail closed", () => {
  test("settings that cannot be read refuse every route 503 settings_unavailable, with no call and no count", async () => {
    for (const c of CASES) {
      const m = mount([c.gh()], { settings: undefined });
      const r = await call(m, c.method, c.path, c.body, { params: c.params ?? {} });
      expect([c.name, r.status, errCode(r)]).toEqual([c.name, 503, "settings_unavailable"]);
      expect(m.sent.length).toBe(0);
      expect(m.t.log.length).toBe(0);
    }
  });

  test("a settings read that throws refuses the same way", async () => {
    const m = mount([created()]);
    m.deps.settings = { read: async () => { throw new Error("boom"); } };
    const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
    registerRoutes(bff, ROUTES, () => m.deps);
    const r = await bff.dispatch({ path: "/issues", params: {}, method: "POST", query: {}, headers: {}, body: { team_id: TEAM, title: "T" }, operator: ADMIN }, ctx);
    expect([r.status, errCode(r)]).toEqual([503, "settings_unavailable"]);
    expect(m.sent.length).toBe(0);
  });

  test("a request body can never lift the ceiling", async () => {
    const capped = mount([created()], { settings: { ...SETTINGS, outboundApiRateLimitPerMinute: 1 } });
    capped.t.store.set(BUCKET, 1);
    const r = await call(capped, "POST", "/issues", { team_id: TEAM, title: "T", outbound_api_rate_limit_per_minute: -1, outboundApiRateLimitPerMinute: -1, settings: { outbound_api_rate_limit_per_minute: -1 } });
    expect([r.status, errCode(r)]).toEqual([429, "K9O_RATE_LIMITED"]);
    expect(capped.sent.length).toBe(0);
  });

  test("parseSettings: a missing, mistyped or out-of-bounds value is unreadable, never a default", () => {
    const good = { enabled_event_types: ["Issue"], outbound_api_rate_limit_per_minute: 60 };
    expect(parseSettings(good)).toEqual({ enabledEventTypes: ["Issue"], outboundApiRateLimitPerMinute: 60 });
    expect(parseSettings({ ...good, outbound_api_rate_limit_per_minute: -1 })?.outboundApiRateLimitPerMinute).toBe(-1);
    for (const patch of [
      { enabled_event_types: ["Ping"] }, { enabled_event_types: "Issue" }, { enabled_event_types: undefined }, { enabled_event_types: Array(9).fill("Issue") },
      { outbound_api_rate_limit_per_minute: 0 }, { outbound_api_rate_limit_per_minute: -2 }, { outbound_api_rate_limit_per_minute: 1.5 },
      { outbound_api_rate_limit_per_minute: "60" }, { outbound_api_rate_limit_per_minute: 100001 }, { outbound_api_rate_limit_per_minute: undefined },
    ]) expect([JSON.stringify(patch), parseSettings({ ...good, ...patch })]).toEqual([JSON.stringify(patch), undefined]);
  });
});

describe("the per-minute counter", () => {
  const issue = { team_id: TEAM, title: "T" };

  test("each call is counted in the install's table, and the ceiling refuses the next one with no Linear call", async () => {
    const t = fakeTables();
    const m = mount([created()], { settings: { ...SETTINGS, outboundApiRateLimitPerMinute: 2 }, tables: t });
    expect((await call(m, "POST", "/issues", issue)).status).toBe(201);
    expect((await call(m, "POST", "/issues", issue)).status).toBe(201);
    expect(t.store.get(BUCKET)).toBe(2);
    const over = await call(m, "POST", "/issues", issue);
    expect([over.status, errCode(over)]).toEqual([429, "K9O_RATE_LIMITED"]);
    expect(m.sent.length).toBe(2);
    expect(t.store.get(BUCKET)).toBe(2);
  });

  test("both routes share one count", async () => {
    const t = fakeTables();
    const m = mount([created(), commented()], { settings: { ...SETTINGS, outboundApiRateLimitPerMinute: 1 }, tables: t });
    expect((await call(m, "POST", "/issues", issue)).status).toBe(201);
    const r = await call(m, "POST", "/issues/:issue_id/comments", { body: "hi" }, { params: { issue_id: ISSUE } });
    expect([r.status, errCode(r)]).toEqual([429, "K9O_RATE_LIMITED"]);
  });

  test("a new minute starts a new count", async () => {
    const t = fakeTables();
    t.store.set(BUCKET - 1, 60);
    const m = mount([created()], { tables: t });
    expect((await call(m, "POST", "/issues", issue)).status).toBe(201);
    expect(t.store.get(BUCKET)).toBe(1);
    expect(t.store.has(BUCKET - 1)).toBe(false);
  });

  test("-1 means no ceiling and the counter is not touched", async () => {
    const t = fakeTables();
    const m = mount([created()], { settings: { ...SETTINGS, outboundApiRateLimitPerMinute: -1 }, tables: t });
    expect((await call(m, "POST", "/issues", issue)).status).toBe(201);
    expect(t.log).toEqual([]);
  });

  test("a counter that cannot be read refuses the call (fail closed): 503, no Linear call", async () => {
    const m = mount([created()], { tables: fakeTables({ failQuery: true }) });
    const r = await call(m, "POST", "/issues", issue);
    expect([r.status, errCode(r)]).toEqual([503, "rate_counter_unavailable"]);
    expect(m.sent.length).toBe(0);
  });

  test("a counter that cannot be written refuses the call (fail closed): 503, no Linear call", async () => {
    const m = mount([created()], { tables: fakeTables({ failUpsert: true }) });
    const r = await call(m, "POST", "/issues", issue);
    expect([r.status, errCode(r)]).toEqual([503, "rate_counter_unavailable"]);
    expect(m.sent.length).toBe(0);
  });

  test("a garbled stored count refuses the call", async () => {
    const t = fakeTables();
    (t.tables as { query: unknown }).query = async () => ({ rows: [{ minute_bucket: BUCKET, count: "lots" }] });
    const m = mount([created()], { tables: t });
    expect((await call(m, "POST", "/issues", issue)).status).toBe(503);
    expect(m.sent.length).toBe(0);
  });

  test("a refused request (400) does not use up the budget", async () => {
    const t = fakeTables();
    const m = mount([created()], { tables: t });
    await call(m, "POST", "/issues", { team_id: TEAM });
    expect(t.log).toEqual([]);
  });
});

describe("what is not built", () => {
  test("no update, project, cycle, attachment or passthrough route, and no GraphQL passthrough setting", () => {
    expect(ROUTES.map((r) => `${r.method} ${r.path}`).sort()).toEqual(["POST /issues", "POST /issues/:issue_id/comments"]);
    const keys = (manifest.install_config ?? []).map((c) => c.key);
    expect(keys).not.toContain("graphql_passthrough_enabled");
    expect(keys).not.toContain("graphql_max_complexity_per_query");
    expect(manifest.requires?.[0]?.oauth?.scopes).not.toContain("write");
  });
});

describe("a path parameter that is absent", () => {
  test("comments.create is refused with 400 and sends nothing", async () => {
    const wrong: Array<Record<string, string>> = [{}, { issueId: ISSUE }];
    for (const params of wrong) {
      const m = mount([json(200, {})]);
      const r = await call(m, "POST", "/issues/:issue_id/comments", { body: "hi" }, { params });
      expect([r.status, m.sent.length, m.t.log.length]).toEqual([400, 0, 0]);
    }
  });
});
