import { describe, expect, test } from "bun:test";
import { createExtensionClient } from "@k9o/extension-runtime";
import { manifest } from "../manifest.ts";
import { COUNT_CAP, STATUS_PATH, makeBffHandlers, registerBff } from "../src/bff.ts";
import type { IngestTables } from "../src/ingest.ts";

type Row = Record<string, unknown>;
const CTX = { client: { pluginToken: "tok_secret_value", baseUrl: "http://x", projectId: "p", projectSlug: "p" } } as never;
const ORG = "org_1";

function stub(events: Row[]) {
  const writes: unknown[] = [];
  const tables: IngestTables = {
    async query(t, filter, opts) {
      expect(t).toBe("linear_events");
      const rows = events.filter((r) => Object.entries(filter ?? {}).every(([k, v]) => r[k] === v));
      return { rows: rows.slice(0, opts?.limit ?? rows.length) };
    },
    async upsert(...a) {
      writes.push(a);
      return { rowCount: 1 };
    },
  };
  return { tables, writes };
}

const ev = (id: string, type: string, at: string, org = ORG): Row => ({
  delivery_id: id, event_type: type, action: "update", organization_id: org, received_at: at,
  payload: { secret: "PAYLOAD-SECRET", title: "Private title", email: "a@b.example" },
});

function setup(events: Row[]) {
  const s = stub(events);
  const h = makeBffHandlers({ tablesFor: () => s.tables });
  const req = (query: Record<string, string | string[]>) => ({ path: "", params: {}, method: "GET", query, headers: {}, body: null }) as never;
  return { ...s, h, req };
}

describe("GET /sync/status", () => {
  test("a fresh install answers 200 with zeros and an empty list, never 404", async () => {
    const { h, req } = setup([]);
    const r = await h.status(req({ installationId: ORG }), CTX);
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ installation_id: ORG, account_id: ORG, per_resource: [], count_cap: COUNT_CAP, approximate: false });
  });

  test("counts come from ledger rows; the catch-up state and run rows are not events", async () => {
    const { h, req, writes } = setup([
      ev("d1", "Issue", "2026-11-01T10:00:00.000Z"),
      ev("d2", "Issue", "2026-11-03T10:00:00.000Z"),
      ev("d3", "Comment", "2026-11-02T10:00:00.000Z"),
      ev("d4", "Issue", "2026-11-09T10:00:00.000Z", "org_other"),
      { ...ev("catch-up:state", "CatchUp", "2026-11-20T10:00:00.000Z", ""), payload: { organizationId: null, watermark: "2026-11-20T09:00:00.000Z", sweep: null, retry_not_before: null } },
      { ...ev("catch-up:run1", "CatchUp", "2026-11-20T10:00:00.000Z"), action: "run" },
      { ...ev("catch-up:state", "Issue", "2026-11-21T10:00:00.000Z"), payload: {} },
    ]);
    const b = (await h.status(req({ installationId: ORG }), CTX)).body as Record<string, any>;
    expect(b["per_resource"]).toEqual([
      { resource_type: "Comment", last_cursor: "", events_consumed: 1, last_event_at: Date.parse("2026-11-02T10:00:00.000Z") / 1000 },
      { resource_type: "Issue", last_cursor: "", events_consumed: 2, last_event_at: Date.parse("2026-11-03T10:00:00.000Z") / 1000 },
    ]);
    expect(b["last_sync_completed_at"]).toBe(Date.parse("2026-11-20T10:00:00.000Z") / 1000);
    expect("last_sync_started_at" in b).toBe(false);
    expect(writes).toHaveLength(0);
  });

  test("an open sweep reports its start, not a completion", async () => {
    const state = { ...ev("catch-up:state", "CatchUp", "2026-11-20T10:00:00.000Z", ""), payload: { organizationId: ORG, watermark: "2026-11-19T00:00:00.000Z", sweep: { since: "2026-11-19T00:00:00.000Z", kind_index: 1, after: "CURSOR-SECRET", max_updated: null, started_at: "2026-11-20T09:30:00.000Z" }, retry_not_before: null } };
    const { h, req } = setup([state]);
    const b = (await h.status(req({ installationId: ORG }), CTX)).body as Record<string, any>;
    expect(b["last_sync_started_at"]).toBe(Date.parse("2026-11-20T09:30:00.000Z") / 1000);
    expect("last_sync_completed_at" in b).toBe(false);
    expect(JSON.stringify(b)).not.toContain("CURSOR-SECRET");
  });

  test("a state row that belongs to another organization is not shown", async () => {
    const state = { ...ev("catch-up:state", "CatchUp", "2026-11-20T10:00:00.000Z", "org_other"), payload: { organizationId: "org_other", watermark: "2026-11-19T00:00:00.000Z", sweep: null } };
    const { h, req } = setup([state]);
    const b = (await h.status(req({ installationId: ORG }), CTX)).body as Record<string, any>;
    expect(Object.keys(b).sort()).toEqual(["account_id", "approximate", "count_cap", "installation_id", "per_resource"]);
  });

  test("missing, blank or empty-array installationId is 400 invalid_request", async () => {
    const { h, req } = setup([]);
    for (const q of [{}, { installationId: "" }, { installationId: "   " }, { installationId: [] as string[] }]) {
      const r = await h.status(req(q), CTX);
      expect(r.status).toBe(400);
      expect((r.body as { code: string }).code).toBe("invalid_request");
    }
  });

  test("no field outside the allowlist: no payload, token, title or email", async () => {
    const { h, req } = setup([ev("d1", "Issue", "2026-11-01T10:00:00.000Z")]);
    const r = await h.status(req({ installationId: ORG }), CTX);
    const b = r.body as Record<string, any>;
    expect(Object.keys(b).sort()).toEqual(["account_id", "approximate", "count_cap", "installation_id", "per_resource"]);
    expect(Object.keys(b["per_resource"][0]).sort()).toEqual(["events_consumed", "last_cursor", "last_event_at", "resource_type"]);
    expect(JSON.stringify(r.body)).not.toMatch(/SECRET|tok_secret|Private title|a@b\.example|delivery_id|d1/);
  });

  test("a full read marks the counts approximate", async () => {
    const rows = Array.from({ length: COUNT_CAP }, (_, i) => ev(`d${i}`, "Issue", "2026-11-01T10:00:00.000Z"));
    const { h, req } = setup(rows);
    const b = (await h.status(req({ installationId: ORG }), CTX)).body as Record<string, any>;
    expect(b["approximate"]).toBe(true);
    expect(b["per_resource"][0].events_consumed).toBe(COUNT_CAP);
  });
});

describe("route table", () => {
  test("registered paths are the manifest's operator endpoints; the schedule paths stay 404 for other callers", () => {
    const bff = createExtensionClient({ context: { pluginToken: "t", baseUrl: "http://127.0.0.1:0", projectId: "p", projectSlug: "p" } }).bff;
    registerBff(bff, "linear");
    expect([...bff.registeredPaths()]).toEqual([STATUS_PATH]);
    const op = (manifest.external_endpoints ?? []).filter((e) => (e as { auth: string }).auth === "operator-jwt");
    // The status route is PROJECT_VIEWER; the two outbound routes (src/routes.ts, test/routes.test.ts) are PROJECT_ADMIN.
    expect(op.map((e) => `${e.method}:${e.path}`)).toEqual(["GET:/sync/status", "POST:/issues", "POST:/issues/:issue_id/comments"]);
    expect((op[0] as { min_role?: string }).min_role).toBe("PROJECT_VIEWER");
  });
});
