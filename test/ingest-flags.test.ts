/**
 * The `enabled_event_types` setting at the ingest: an unlisted event type is acknowledged and dropped, and the only write is an
 * integer count per event type. A setting that cannot be read throws before anything is written, so the gateway retries.
 */
import { describe, expect, test } from "bun:test";
import { DROPPED_TABLE, OTHER_EVENT_KEY, ingestWithSettings, type IngestTables } from "../src/ingest.ts";
import { EVENT_TYPES, parseSettings } from "../src/settings.ts";
import { configSettingsReader, configValuesReader } from "../function/config-reader.ts";
import { readFileSync } from "node:fs";

type Row = Record<string, unknown>;

function fakeTables(opts: { failQuery?: boolean } = {}) {
  const store = new Map<string, Row[]>();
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
    async query(name, filter) {
      if (opts.failQuery) throw new Error("db down");
      return { rows: (store.get(name) ?? []).filter((r) => Object.entries(filter ?? {}).every(([k, v]) => r[k] === v)) };
    },
  };
  return { tables, store, writes };
}

const body = (type: unknown, extra: Row = {}) => ({
  type, action: "create", organizationId: "org1", createdAt: "2026-11-26T10:00:00.000Z", webhookTimestamp: 1,
  data: { id: "i1", identifier: "ENG-1", title: "T", teamId: "t1", createdAt: "2026-11-26T10:00:00.000Z", updatedAt: "2026-11-26T10:00:00.000Z" }, ...extra,
});
const delivery = (obj: unknown) => ({ deliveryId: "gw", body: JSON.stringify(obj), json: obj });
const enabled = (...t: string[]) => async () => t;

describe("ingestWithSettings", () => {
  test("a listed type is ingested as before", async () => {
    const { tables, store } = fakeTables();
    const r = await ingestWithSettings(delivery(body("Issue")), tables, enabled("Issue"));
    expect(r).toMatchObject({ status: "applied", event_type: "Issue" });
    expect(store.get("linear_issues")?.length).toBe(1);
    expect(store.has(DROPPED_TABLE)).toBe(false);
  });

  test("an unlisted type is acknowledged and dropped: the only write is the integer count", async () => {
    const { tables, store, writes } = fakeTables();
    const r = await ingestWithSettings(delivery(body("Issue")), tables, enabled("Project"));
    expect(r).toEqual({ status: "dropped", event_type: "Issue" });
    expect(writes).toEqual([{ table: DROPPED_TABLE, row: { event_type: "Issue", count: 1 } }]);
    expect([...store.keys()]).toEqual([DROPPED_TABLE]);
  });

  test("Cycle is recorded only when listed", async () => {
    const off = fakeTables();
    expect((await ingestWithSettings(delivery(body("Cycle")), off.tables, enabled("Issue", "Project", "Comment"))).status).toBe("dropped");
    const on = fakeTables();
    expect((await ingestWithSettings(delivery(body("Cycle")), on.tables, enabled("Cycle"))).status).toBe("applied");
    expect(on.store.has(DROPPED_TABLE)).toBe(false);
  });

  test("the count is one row per event type, incremented, never a row per delivery", async () => {
    const { tables, store } = fakeTables();
    for (let i = 0; i < 3; i++) await ingestWithSettings(delivery(body("Issue", { n: i })), tables, enabled());
    await ingestWithSettings(delivery(body("Comment")), tables, enabled());
    expect(store.get(DROPPED_TABLE)).toEqual([{ event_type: "Issue", count: 3 }, { event_type: "Comment", count: 1 }]);
  });

  test("an unknown, missing or odd type counts under `other`: a body cannot create rows by naming types", async () => {
    const { tables, store } = fakeTables();
    for (const type of ["X1", "X2", "Foo", undefined, "__proto__", 5, null]) await ingestWithSettings(delivery(body(type)), tables, enabled("Issue"));
    expect(store.get(DROPPED_TABLE)).toEqual([{ event_type: OTHER_EVENT_KEY, count: 7 }]);
  });

  test("an unlisted type that is not one of the eight is never ingested, even when listed by name", async () => {
    const { tables, store } = fakeTables();
    const r = await ingestWithSettings(delivery(body("Foo")), tables, enabled("Foo"));
    // Listing a name outside the eight cannot happen through the setting; the ingest still never writes an entity for it.
    expect(r.status === "applied" ? (r as { event_type: string }).event_type : "x").toBe("unknown");
    expect(store.has("linear_issues")).toBe(false);
  });

  test("a signed body that is not a JSON object is acknowledged and ignored, nothing counted", async () => {
    const { tables, writes } = fakeTables();
    const r = await ingestWithSettings({ deliveryId: "gw", body: "not json" }, tables, enabled("Issue"));
    expect(r).toMatchObject({ status: "ignored" });
    expect(writes).toEqual([]);
  });

  test("settings that cannot be read throw before anything is written", async () => {
    const { tables, writes } = fakeTables();
    await expect(ingestWithSettings(delivery(body("Issue")), tables, async () => undefined)).rejects.toThrow(/settings_unavailable/);
    await expect(ingestWithSettings(delivery(body("Issue")), tables, async () => { throw new Error("x"); })).rejects.toThrow();
    expect(writes).toEqual([]);
  });

  test("a count that cannot be written throws, so the gateway retries", async () => {
    const { tables } = fakeTables({ failQuery: true });
    await expect(ingestWithSettings(delivery(body("Issue")), tables, enabled())).rejects.toThrow();
  });

  test("the setting's values are the types the normaliser knows", () => {
    const src = readFileSync(new URL("../src/webhook.ts", import.meta.url), "utf8");
    const known = /KNOWN_EVENT_TYPES = new Set<string>\(\[([^\]]*)\]/.exec(src)![1]!.match(/"(\w+)"/g)!.map((s) => s.replaceAll('"', ""));
    expect([...(EVENT_TYPES as readonly string[])].sort()).toEqual(known.sort());
  });
});

describe("the settings read (function/config-reader.ts)", () => {
  const client = { baseUrl: "https://api.example.test", projectSlug: "p", extensionSlug: "linear", pluginToken: "tok" };
  const values = { enabled_event_types: ["Issue", "Comment"], outbound_api_rate_limit_per_minute: 30, retention_days: 120 };
  const fetcher = (res: { status: number; body?: unknown } | Error, seen: string[] = []) =>
    (async (url: string) => {
      seen.push(url);
      if (res instanceof Error) throw res;
      return { status: res.status, json: async () => res.body };
    }) as never;

  test("a 200 is read from the install's own config route", async () => {
    const seen: string[] = [];
    expect(await configSettingsReader(client, fetcher({ status: 200, body: { data: { values } } }, seen)).read()).toEqual({ enabledEventTypes: ["Issue", "Comment"], outboundApiRateLimitPerMinute: 30 });
    expect(seen).toEqual(["https://api.example.test/@p/extensions/linear/config"]);
    expect(await configValuesReader(client, fetcher({ status: 200, body: { data: { values } } })).values()).toEqual(values);
  });

  test("every failure is unreadable: non-200, needsReview, a missing value, a throw", async () => {
    for (const res of [
      { status: 500 }, { status: 404, body: {} }, { status: 200, body: { data: { values, needsReview: true } } },
      { status: 200, body: { data: { values: { ...values, enabled_event_types: undefined } } } }, { status: 200, body: {} }, { status: 200, body: { data: null } },
      new Error("net"),
    ]) expect(await configSettingsReader(client, fetcher(res as never)).read()).toBeUndefined();
    expect(parseSettings({})).toBeUndefined();
    expect(await configValuesReader(client, fetcher({ status: 500 })).values()).toBeUndefined();
  });
});
