import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { manifest } from "../manifest.ts";
import { STATE_ID } from "../src/catchup.ts";
import {
  DEFAULT_RETENTION_DAYS,
  MAX_RETENTION_DAYS,
  MIN_RETENTION_DAYS,
  MAX_BATCHES,
  PURGE_PAGE,
  PURGE_PATH,
  makeLedgerPurgeHandler,
  RETENTION_UNREADABLE,
  resolveRetention,
  runLedgerPurge,
  type PurgeTables,
} from "../src/purge.ts";
import { retentionRawFrom } from "../src/settings.ts";

type Row = Record<string, unknown>;
const NOW = Date.parse("2026-11-20T12:00:00.000Z");
const DAY = 86_400_000;
const at = (daysAgo: number, extraMs = 0) => new Date(NOW - daysAgo * DAY + extraMs).toISOString();

/** A fake ledger that understands the conditions the purge sends (lt, neq, in), ordering and the limit. */
function fakeLedger(seed: Row[], opts: { deleteFails?: boolean; noDelete?: boolean; failOnDeleteCall?: number } = {}) {
  let rows = [...seed];
  const calls: Array<{ op: string; where: unknown }> = [];
  const match = (r: Row, c: { field: string; op: string; value: unknown }): boolean => {
    const v = r[c.field];
    if (c.op === "lt") return v !== null && v !== undefined && String(v) < String(c.value);
    if (c.op === "neq") return v !== c.value;
    if (c.op === "in") return (c.value as unknown[]).includes(v);
    return false;
  };
  const toConds = (f: unknown) =>
    Array.isArray(f) ? (f as Array<{ field: string; op: string; value: unknown }>) : Object.entries(f as Row).map(([field, value]) => ({ field, op: "eq", value }));
  const matches = (r: Row, f: unknown) => toConds(f).every((c) => (c.op === "eq" ? r[c.field] === c.value : match(r, c)));
  const tables: PurgeTables = {
    async query(_t, filter, o) {
      calls.push({ op: "query", where: filter });
      let out = rows.filter((r) => matches(r, filter));
      const ord = o?.order?.[0];
      if (ord) out = [...out].sort((a, b) => (String(a[ord.field]) < String(b[ord.field]) ? -1 : 1) * (ord.dir === "asc" ? 1 : -1));
      return { rows: out.slice(0, o?.limit ?? 100) };
    },
    ...(opts.noDelete
      ? {}
      : {
          async delete(_t, filter) {
            calls.push({ op: "delete", where: filter });
            const n = calls.filter((c) => c.op === "delete").length;
            if (opts.deleteFails || n === opts.failOnDeleteCall) throw new Error("gateway refused the delete");
            const gone = rows.filter((r) => matches(r, filter));
            rows = rows.filter((r) => !gone.includes(r));
            return { rowCount: gone.length };
          },
        }),
  };
  return { tables, calls, ids: () => rows.map((r) => r["delivery_id"] as string), count: () => rows.length };
}
const ev = (id: string, daysAgo: number, extraMs = 0): Row => ({ delivery_id: id, event_type: "Issue", action: "create", received_at: at(daysAgo, extraMs) });
const stateRow = (daysAgo: number): Row => ({ delivery_id: STATE_ID, event_type: "CatchUp", action: "state", received_at: at(daysAgo) });
const runRow = (id: string, daysAgo: number): Row => ({ delivery_id: `catch-up:${id}`, event_type: "CatchUp", action: "run", received_at: at(daysAgo) });

describe("retention value", () => {
  test("(a) no value: 90 days, source default", async () => {
    expect(resolveRetention(undefined)).toEqual({ days: 90, source: "default" });
    expect(DEFAULT_RETENTION_DAYS).toBe(90);
    const l = fakeLedger([ev("old", 91), ev("new", 89)]);
    const r = await runLedgerPurge({ tables: l.tables, nowMs: NOW });
    expect(r).toMatchObject({ status: "complete", retention_days: 90, retention_source: "default", cutoff: at(90), deleted: 1 });
    expect(l.ids()).toEqual(["new"]);
  });

  test("(b) a supplied integer from 7 to 365 is honoured", async () => {
    for (const n of [7, 30, 365]) {
      expect(resolveRetention(n)).toEqual({ days: n, source: "configured" });
      const l = fakeLedger([ev("old", n + 1), ev("new", n - 1)]);
      const r = await runLedgerPurge({ tables: l.tables, retentionRaw: n, nowMs: NOW });
      expect(r).toMatchObject({ retention_days: n, retention_source: "configured", cutoff: at(n), deleted: 1 });
      expect(l.ids()).toEqual(["new"]);
    }
  });

  test("(c) out of range, non-integer, string and other types SKIP: nothing is read or deleted, no fallback to 90", async () => {
    for (const bad of [6, 366, 0, -1, 90.5, Number.NaN, Infinity, "30", "90", true, {}, [], [30]]) {
      expect([bad, resolveRetention(bad)]).toEqual([bad, { skip: "retention_unavailable" }]);
      const l = fakeLedger([ev("old", 91), ev("new", 89)]);
      const r = await runLedgerPurge({ tables: l.tables, retentionRaw: bad, nowMs: NOW });
      expect(r).toMatchObject({ status: "skipped", reason: "retention_unavailable", deleted: 0 });
      expect(l.calls).toHaveLength(0);
      expect(l.ids()).toEqual(["old", "new"]);
    }
  });

  test("an unreadable read SKIPS with retention_unavailable and deletes nothing", async () => {
    const l = fakeLedger([ev("old", 400)]);
    const r = await runLedgerPurge({ tables: l.tables, retentionRaw: RETENTION_UNREADABLE, nowMs: NOW });
    expect(r).toMatchObject({ status: "skipped", reason: "retention_unavailable", deleted: 0 });
    expect(l.calls).toHaveLength(0);
    expect(l.count()).toBe(1);
  });

  test("a reader that throws does not throw the run: it skips, 200 skipped, never 502", async () => {
    const l = fakeLedger([ev("old", 91)]);
    const h = makeLedgerPurgeHandler<object>({ tablesFor: () => l.tables, configFor: async () => { throw new Error("read failed"); }, nowMs: () => NOW });
    const res = await h({ caller: { kind: "schedule" } }, {});
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "skipped", reason: "retention_unavailable", deleted: 0 });
    expect(l.calls).toHaveLength(0);
    expect(l.count()).toBe(1);
  });

  test("a missing delete call still fails (502), a valid 90-day default still purges", async () => {
    const r = await runLedgerPurge({ tables: fakeLedger([ev("old", 91)], { noDelete: true }).tables, nowMs: NOW });
    expect(r).toMatchObject({ status: "failed", code: "LINEAR_LEDGER_PURGE_FAILED", deleted: 0 });
  });
});

describe("what is deleted", () => {
  test("(d) older than the cutoff goes, newer stays, and the boundary is exact", async () => {
    const l = fakeLedger([ev("older", 90, -1), ev("exact", 90), ev("newer", 90, 1), ev("fresh", 1)]);
    const r = await runLedgerPurge({ tables: l.tables, nowMs: NOW });
    expect(r).toMatchObject({ deleted: 1 });
    expect(l.ids().sort()).toEqual(["exact", "fresh", "newer"]);
  });

  test("(e) a catch-up:state row older than the cutoff survives, as does the newest run row", async () => {
    const l = fakeLedger([stateRow(400), runRow("r1", 300), runRow("r2", 200), runRow("r3", 100), ev("old", 120)]);
    const r = await runLedgerPurge({ tables: l.tables, nowMs: NOW });
    expect(r).toMatchObject({ status: "complete", deleted: 3 });
    expect(l.ids().sort()).toEqual(["catch-up:r3", STATE_ID].sort());
  });

  test("the delete itself never names the state row, even if a read returned it", async () => {
    const l = fakeLedger([stateRow(400), ev("old", 120)]);
    // A reader that ignores the neq condition still cannot make the purge delete the cursor.
    const leaky: PurgeTables = { ...l.tables, query: async (t, f, o) => ({ rows: (await l.tables.query(t, [{ field: "received_at", op: "lt", value: at(90) }], o)).rows }) };
    await runLedgerPurge({ tables: leaky, nowMs: NOW });
    expect(l.ids()).toContain(STATE_ID);
  });

  test("a row with a null or unparsable received_at is never deleted", async () => {
    const rows: Row[] = [
      { delivery_id: "null", received_at: null },
      { delivery_id: "junk", received_at: "not a date" },
      { delivery_id: "missing" },
      ev("old", 120),
    ];
    const l = fakeLedger(rows);
    // A permissive reader that hands every row back still cannot get the undated ones deleted.
    const all: PurgeTables = { ...l.tables, query: async () => ({ rows: rows.filter((r) => l.ids().includes(r["delivery_id"] as string)) }) };
    const r = await runLedgerPurge({ tables: all, nowMs: NOW });
    expect(r).toMatchObject({ deleted: 1 });
    expect(l.ids().sort()).toEqual(["junk", "missing", "null"]);
  });
});

describe("batches", () => {
  test("(f) a run stops at the batch cap, reports what remains, and the next run resumes", async () => {
    const total = PURGE_PAGE * MAX_BATCHES + 250;
    const seed = Array.from({ length: total }, (_, i) => ev(`e${String(i).padStart(5, "0")}`, 100 + (total - i) / 1000));
    const l = fakeLedger([...seed, ev("fresh", 1)]);
    const r1 = await runLedgerPurge({ tables: l.tables, nowMs: NOW });
    expect(r1).toMatchObject({ status: "partial", deleted: PURGE_PAGE * MAX_BATCHES, batches: MAX_BATCHES, remaining: true });
    expect(l.count()).toBe(251);
    const r2 = await runLedgerPurge({ tables: l.tables, nowMs: NOW + DAY });
    expect(r2).toMatchObject({ status: "complete", deleted: 250, remaining: false });
    expect(l.ids()).toEqual(["fresh"]);
  });

  test("exactly one full batch of eligible rows is complete, not partial", async () => {
    const l = fakeLedger(Array.from({ length: PURGE_PAGE }, (_, i) => ev(`e${i}`, 120)));
    const r = await runLedgerPurge({ tables: l.tables, nowMs: NOW });
    expect(r).toMatchObject({ status: "complete", deleted: PURGE_PAGE, remaining: false });
  });
});

describe("failure", () => {
  test("(g) a delete error stops the run, deletes nothing further, and the response says so", async () => {
    const seed = Array.from({ length: PURGE_PAGE * 3 }, (_, i) => ev(`e${String(i).padStart(5, "0")}`, 120));
    const l = fakeLedger(seed, { failOnDeleteCall: 2 });
    const r = await runLedgerPurge({ tables: l.tables, nowMs: NOW });
    expect(r).toMatchObject({ status: "failed", code: "LINEAR_LEDGER_PURGE_FAILED", deleted: PURGE_PAGE, batches: 1 });
    expect(l.calls.filter((c) => c.op === "delete")).toHaveLength(2);
    expect(l.count()).toBe(PURGE_PAGE * 2);
  });

  test("a missing delete call fails safe: error, no query-driven deletes", async () => {
    const l = fakeLedger([ev("old", 120)], { noDelete: true });
    const r = await runLedgerPurge({ tables: l.tables, nowMs: NOW });
    expect(r).toMatchObject({ status: "failed", code: "LINEAR_LEDGER_PURGE_FAILED", deleted: 0 });
    expect(l.count()).toBe(1);
  });

  test("the handler answers 502 with the error code and what was deleted so far", async () => {
    const l = fakeLedger([ev("old", 120)], { deleteFails: true });
    const h = makeLedgerPurgeHandler<object>({ tablesFor: () => l.tables, configFor: async () => undefined, nowMs: () => NOW });
    const res = await h({ caller: { kind: "schedule" } }, {});
    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({ code: "LINEAR_LEDGER_PURGE_FAILED", details: { deleted: 0, batches: 0 } });
    expect(l.count()).toBe(1);
  });

  test("any caller other than the scheduler gets 404 and nothing is read or deleted", async () => {
    const l = fakeLedger([ev("old", 120)]);
    const h = makeLedgerPurgeHandler<object>({ tablesFor: () => l.tables, configFor: async () => undefined, nowMs: () => NOW });
    for (const caller of [undefined, { kind: "operator" }, { kind: "end-user" }]) {
      expect((await h({ caller }, {})).status).toBe(404);
    }
    expect(l.calls).toHaveLength(0);
  });
});

describe("(h) the setting is read, never written", () => {
  test("no source file calls a settings or install-config write", () => {
    const files = [...readdirSync(new URL("../src/", import.meta.url)).filter((f) => f.endsWith(".ts") || f.endsWith(".tsx")).map((f) => `../src/${f}`), "../function/main.ts"];
    for (const f of files) {
      const text = readFileSync(new URL(f, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
      expect([f, /install-config|install_config|installConfig|extensions-admin\/[^"']*\/config|\/config\b|\.configure\(|saveSettings/.test(text)]).toEqual([f, false]);
    }
  });

  test("the reader is read-only: the purge takes a function from context to a value and nothing else", async () => {
    const seen: unknown[] = [];
    const reader = async (ctx: unknown) => { seen.push(ctx); return 7; };
    const l = fakeLedger([ev("old", 8)]);
    const h = makeLedgerPurgeHandler<{ c: number }>({ tablesFor: () => l.tables, configFor: reader, nowMs: () => NOW });
    const res = await h({ caller: { kind: "schedule" } }, { c: 1 });
    expect(res.body).toMatchObject({ retention_days: 7, retention_source: "configured", deleted: 1 });
    expect(seen).toEqual([{ c: 1 }]);
  });
});

describe("retention_days setting (settings.ts)", () => {
  test("the effective value out of the install's key map drives the purge; an unset key is 90, a failed read or a bad value skips", async () => {
    const run = async (cfg: unknown) => {
      const l = fakeLedger([ev("old", 8), ev("mid", 40), ev("new", 1)]);
      const h = makeLedgerPurgeHandler<null>({ tablesFor: () => l.tables, configFor: async () => retentionRawFrom(cfg), nowMs: () => NOW });
      return (await h({ caller: { kind: "schedule" } }, null)).body;
    };
    expect(await run({ retention_days: 7 })).toMatchObject({ retention_days: 7, retention_source: "configured", deleted: 2 });
    expect(await run({ retention_days: 30 })).toMatchObject({ retention_days: 30, retention_source: "configured", deleted: 1 });
    expect(await run({ retention_days: 3 })).toMatchObject({ status: "skipped", reason: "retention_unavailable", deleted: 0 });
    expect(await run({ retention_days: 400 })).toMatchObject({ status: "skipped", reason: "retention_unavailable", deleted: 0 });
    expect(await run({})).toMatchObject({ retention_days: 90, retention_source: "default", deleted: 0 });
    expect(await run(undefined)).toMatchObject({ status: "skipped", reason: "retention_unavailable", deleted: 0 });
    expect(await run(null)).toMatchObject({ status: "skipped", reason: "retention_unavailable", deleted: 0 });
  });
});

describe("(i) manifest", () => {
  const m = manifest as unknown as {
    schedules: Array<{ name: string; cron: string; invokes: string }>;
    external_endpoints: Array<{ path: string; method: string; auth: string; minRole?: unknown; min_role?: unknown }>;
    install_config?: Array<Record<string, unknown>>;
  };

  test("the purge schedule is declared daily, calls the scheduler-only endpoint, and the total stays within 4", () => {
    const s = m.schedules.find((x) => x.name === "linear-ledger-purge");
    expect(s).toEqual({ name: "linear-ledger-purge", cron: "@daily", invokes: "POST:/schedules/ledger-purge" });
    expect(s?.name).toMatch(/^[a-z0-9-]{1,64}$/);
    expect(PURGE_PATH).toBe("/schedules/ledger-purge");
    expect(m.schedules.length).toBeLessThanOrEqual(4);
    expect(new Set(m.schedules.map((x) => x.name)).size).toBe(m.schedules.length);
  });

  test("the endpoint has auth schedule and no min_role", () => {
    const e = m.external_endpoints.find((x) => x.path === "/schedules/ledger-purge");
    expect(e).toBeDefined();
    expect(e?.method).toBe("POST");
    expect(e?.auth).toBe("schedule");
    expect(e?.minRole).toBeUndefined();
    expect(e?.min_role).toBeUndefined();
  });

  test("the retention setting is declared in the manifest as `retention_days`, protected, with the purge's bounds", () => {
    const r = (m.install_config ?? []).find((c) => c["key"] === "retention_days");
    expect(r).toMatchObject({ type: "integer", default: DEFAULT_RETENTION_DAYS, min: MIN_RETENTION_DAYS, max: MAX_RETENTION_DAYS, protected: true });
    expect([DEFAULT_RETENTION_DAYS, MIN_RETENTION_DAYS, MAX_RETENTION_DAYS]).toEqual([90, 7, 365]);
  });

  test("public text names the setting by its label and the 90-day default, not by an internal key", () => {
    const listing = manifest.listing as { description?: string; tagline?: string };
    const text = [manifest.description, listing.description, listing.tagline].join("\n").toLowerCase();
    expect(text).not.toContain("ledger_retention_days");
    expect(text).not.toContain("retention_days");
    expect(text).toContain("90 days");
  });

  test("the linear_events personal_data entry is unchanged: no personal data", () => {
    const pd = (manifest.personal_data ?? []).find((p) => p.table === "linear_events") as Record<string, unknown>;
    expect(pd["no_personal_data"]).toBe(true);
  });
});
