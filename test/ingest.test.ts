import { describe, expect, test } from "bun:test";
import { ingestDelivery, ledgerPayload, type IngestTables } from "../src/ingest.ts";
import { personEmail, sha256Hex } from "../src/webhook.ts";

type Row = Record<string, unknown>;

/** In-memory `tables` honouring the conflict target, with an injectable failure. */
function fakeTables(opts: { failOn?: string; ignoreFilter?: boolean } = {}) {
  const store = new Map<string, Row[]>();
  const calls: string[] = [];
  const tables: IngestTables = {
    async upsert(name, row, o) {
      calls.push(name);
      if (opts.failOn === name) throw new Error(`boom:${name}`);
      const rows = store.get(name) ?? [];
      const key = o?.conflictTarget ?? [];
      const i = rows.findIndex((r) => key.length > 0 && key.every((k) => r[k] === row[k]));
      if (i >= 0) rows[i] = row;
      else rows.push(row);
      store.set(name, rows);
      return { rowCount: 1 };
    },
    async query(name, filter, o) {
      if (opts.ignoreFilter) return { rows: (store.get(name) ?? []).slice(0, o?.limit ?? Infinity) };
      const rows = (store.get(name) ?? []).filter((r) => Object.entries(filter ?? {}).every(([k, v]) => r[k] === v));
      return { rows };
    },
  };
  return { tables, store, calls };
}

const OLD = "2020-01-01T00:00:00.000Z";
const issueEvent = {
  type: "Issue",
  action: "create",
  organizationId: "org_1",
  createdAt: OLD,
  webhookId: "wh_1",
  actor: { id: "usr_2", name: "Bob", email: "Bob@Example.com" },
  data: {
    id: "iss_1",
    identifier: "ENG-42",
    title: "Fix it",
    description: "d",
    state: { name: "Todo" },
    priority: 2,
    estimate: 3,
    team: { id: "team_1" },
    project: { id: "prj_1" },
    assignee: { id: "usr_1", email: "  Alice@Example.COM " },
    creator: { id: "usr_2" },
    labels: { nodes: [{ id: "lbl_1" }, { id: "lbl_2" }] },
    dueDate: "2026-11-01",
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-02T00:00:00.000Z",
  },
};
const delivery = (obj: unknown, deliveryId = "d1") => ({ deliveryId, body: JSON.stringify(obj), json: obj });

describe("personEmail", () => {
  test("trims and lower-cases the email the person object carries", () => {
    expect(personEmail({ id: "u1", email: "  Ann.Lee@Example.COM \t" }, undefined)).toBe("ann.lee@example.com");
  });
  test("falls back to the actor's email only when the actor is that person", () => {
    expect(personEmail({ id: "u1" }, { id: "u1", email: "A@B.co" })).toBe("a@b.co");
    expect(personEmail({ id: "u1" }, { id: "u2", email: "other@b.co" })).toBeNull();
    expect(personEmail({}, { id: "", email: "x@y.z" })).toBeNull();
  });
  test("no email, a blank email or no person is null, never the user id", () => {
    expect(personEmail({ id: "u1" }, undefined)).toBeNull();
    expect(personEmail({ id: "u1", email: "   " }, undefined)).toBeNull();
    expect(personEmail(undefined, { id: "u1", email: "a@b.co" })).toBeNull();
    expect(personEmail("u1", undefined)).toBeNull();
  });
});

describe("ingestDelivery", () => {
  test("applies an Issue: entity row then ledger row, ledger last, keyed on sha256 of the raw body", async () => {
    const { tables, store, calls } = fakeTables();
    const d = delivery(issueEvent);
    const key = `sha256:${await sha256Hex(d.body)}`;
    const r = await ingestDelivery(d, tables, 1_700_000_100_000);
    expect(r).toEqual({ status: "applied", event_id: key, event_type: "Issue", tables_written: ["linear_issues", "linear_issue_people", "linear_events"] });
    expect(calls).toEqual(["linear_issues", "linear_issue_people", "linear_issue_people", "linear_events"]);
    expect(store.get("linear_issues")?.[0]).toMatchObject({
      organization_id: "org_1",
      issue_id: "iss_1",
      identifier: "ENG-42",
      state_name: "Todo",
      priority: 2,
      estimate: 3,
      team_id: "team_1",
      project_id: "prj_1",
      label_ids: ["lbl_1", "lbl_2"],
      due_date: "2026-11-01",
      created_at_linear: "2026-10-01T00:00:00.000Z",
      last_event_at: new Date(1_700_000_100_000).toISOString(),
    });
    // No Linear user id is stored: the people are emails (trimmed, lower-cased), in the link table; the creator's comes from the actor.
    for (const col of ["assignee_id", "creator_id"]) expect(Object.keys(store.get("linear_issues")?.[0] ?? {})).not.toContain(col);
    expect(store.get("linear_issue_people")).toEqual([
      { organization_id: "org_1", issue_id: "iss_1", role: "assignee", email: "alice@example.com" },
      { organization_id: "org_1", issue_id: "iss_1", role: "creator", email: "bob@example.com" },
    ]);
    expect(JSON.stringify([...store.values()])).not.toMatch(/usr_[12]/);
    expect(store.get("linear_events")?.[0]).toMatchObject({
      delivery_id: key,
      event_type: "Issue",
      action: "create",
      organization_id: "org_1",
    });
  });

  test("Project and Comment events land in their own tables", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(
      delivery({
        type: "Project",
        action: "update",
        organizationId: "org_1",
        data: { id: "prj_1", name: "P", state: "started", progress: 0.5, teams: { nodes: [{ id: "team_1" }] }, lead: { id: "usr_1", email: " Lead@X.io" } },
      }),
      tables,
    );
    await ingestDelivery(
      delivery({
        type: "Comment",
        action: "create",
        organizationId: "org_1",
        data: { id: "cmt_1", body: "hi", issue: { id: "iss_1" }, user: { id: "usr_1" }, edited: true },
      }),
      tables,
    );
    expect(store.get("linear_projects")?.[0]).toMatchObject({
      organization_id: "org_1",
      project_id: "prj_1",
      state: "started",
      progress: 0.5,
      team_ids: ["team_1"],
      lead_email: "lead@x.io",
    });
    expect(store.get("linear_comments")?.[0]).toMatchObject({
      organization_id: "org_1",
      comment_id: "cmt_1",
      issue_id: "iss_1",
      body: "hi",
      author_email: null,
      edited: true,
    });
    expect(Object.keys(store.get("linear_comments")?.[0] ?? {})).not.toContain("user_id");
    expect(Object.keys(store.get("linear_projects")?.[0] ?? {})).not.toContain("lead_id");
    expect(store.get("linear_events")?.length).toBe(2);
  });

  test("the same signed body twice (different gateway deliveryId) has one effect", async () => {
    const { tables, store } = fakeTables();
    const first = await ingestDelivery(delivery(issueEvent, "gw-1"), tables);
    const second = await ingestDelivery(delivery(issueEvent, "gw-2-different"), tables);
    expect(second).toEqual({ status: "duplicate", event_id: (first as { event_id: string }).event_id });
    expect(store.get("linear_issues")?.length).toBe(1);
    expect(store.get("linear_events")?.length).toBe(1);
  });

  test("a body with an OLD createdAt is applied, not dropped", async () => {
    const { tables, store } = fakeTables();
    const r = await ingestDelivery(delivery(issueEvent), tables, Date.parse(OLD) + 365 * 86_400_000);
    expect(r.status).toBe("applied");
    expect(store.get("linear_issues")?.length).toBe(1);
  });

  test("a failure on the ledger write leaves no ledger row, and the retry completes", async () => {
    const failing = fakeTables({ failOn: "linear_events" });
    await expect(ingestDelivery(delivery(issueEvent), failing.tables)).rejects.toThrow("boom:linear_events");
    expect(failing.store.get("linear_events")).toBeUndefined();
    expect(failing.store.get("linear_issues")?.length).toBe(1);

    const retry = fakeTables();
    retry.store.set("linear_issues", failing.store.get("linear_issues") ?? []);
    const r = await ingestDelivery(delivery(issueEvent), retry.tables);
    expect(r.status).toBe("applied");
    expect(retry.store.get("linear_issues")?.length).toBe(1);
    expect(retry.store.get("linear_events")?.length).toBe(1);
  });

  test("an unknown event type is ledgered with no entity row", async () => {
    const { tables, store } = fakeTables();
    const r = await ingestDelivery(delivery({ type: "SomethingNew", action: "create", organizationId: "org_1", data: { id: "x1" } }), tables);
    expect(r).toMatchObject({ status: "applied", event_type: "unknown", tables_written: ["linear_events"] });
    expect(store.get("linear_events")?.[0]).toMatchObject({ event_type: "unknown" });
    expect(store.get("linear_issues")).toBeUndefined();
    expect(store.get("linear_projects")).toBeUndefined();
    expect(store.get("linear_comments")).toBeUndefined();
  });

  test("a signed body that is not a JSON object is acknowledged and ignored, never thrown", async () => {
    const { tables, calls } = fakeTables();
    expect(await ingestDelivery({ deliveryId: "d", body: "not json" }, tables)).toEqual({
      status: "ignored",
      reason: "body is not a JSON object",
    });
    expect(await ingestDelivery({ deliveryId: "d", body: "[1,2]", json: [1, 2] }, tables)).toMatchObject({ status: "ignored" });
    expect(await ingestDelivery({ deliveryId: "d", body: "null" }, tables)).toMatchObject({ status: "ignored" });
    expect(calls).toEqual([]);
  });

  test("only linear_* tables of this repo are touched", async () => {
    const { tables, calls } = fakeTables();
    await ingestDelivery(delivery(issueEvent), tables);
    const declared = new Set(["linear_events", "linear_issues", "linear_projects", "linear_comments", "linear_issue_people"]);
    expect(calls.every((c) => declared.has(c))).toBe(true);
  });

  test("the ledger row keeps exactly type, action, organizationId, data_id, webhookTimestamp", async () => {
    const { tables, store } = fakeTables();
    await ingestDelivery(delivery({ ...issueEvent, webhookTimestamp: 1700000000000 }), tables);
    const row = store.get("linear_events")![0]!;
    expect(Object.keys(row["payload"] as object).sort()).toEqual(
      ["action", "data_id", "organizationId", "type", "webhookTimestamp"],
    );
    expect(row["payload"]).toEqual({
      type: "Issue",
      action: "create",
      organizationId: "org_1",
      data_id: "iss_1",
      webhookTimestamp: 1700000000000,
    });
  });

  test("ledgerPayload coerces wrong types to null", () => {
    expect(ledgerPayload({ type: 1, action: {}, organizationId: null, data: "x", webhookTimestamp: "t" })).toEqual({
      type: null, action: null, organizationId: null, data_id: null, webhookTimestamp: null,
    });
  });

  test("issue description, comment body and actor name appear nowhere in the ledger row", async () => {
    const { tables, store } = fakeTables();
    const ev = {
      ...issueEvent,
      actor: { id: "usr_9", name: "ACTOR-NAME-ZQX" },
      updatedFrom: { description: "PREV-DESC-QQ7" },
      data: { ...issueEvent.data, description: "ISSUE-DESC-SECRET-91" },
    };
    await ingestDelivery(delivery(ev), tables);
    const cm = {
      type: "Comment", action: "create", organizationId: "org_1", createdAt: OLD,
      actor: { name: "ACTOR-NAME-ZQX" },
      data: { id: "cm_1", body: "COMMENT-BODY-SECRET-55", issueId: "iss_1", userId: "u1" },
    };
    await ingestDelivery(delivery(cm, "d2"), tables);
    const ledger = JSON.stringify(store.get("linear_events"));
    expect(store.get("linear_events")!.length).toBe(2);
    for (const s of ["ISSUE-DESC-SECRET-91", "COMMENT-BODY-SECRET-55", "ACTOR-NAME-ZQX", "PREV-DESC-QQ7", "Fix it"]) {
      expect(ledger).not.toContain(s);
    }
    // the entity tables still hold the fields they need
    expect(JSON.stringify(store.get("linear_issues"))).toContain("ISSUE-DESC-SECRET-91");
  });

  test("a gateway that ignores the query filter: a new event is applied, not reported duplicate", async () => {
    const { tables, store } = fakeTables({ ignoreFilter: true });
    store.set("linear_events", [{ delivery_id: "sha256:other", event_type: "Issue" }]);
    const r = await ingestDelivery(delivery(issueEvent), tables);
    expect(r.status).toBe("applied");
    expect(store.get("linear_issues")?.length).toBe(1);
    expect(store.get("linear_events")?.length).toBe(2);
  });

  test("filter ignored: duplicate only when the key is among the returned rows", async () => {
    const { tables, store } = fakeTables({ ignoreFilter: true });
    const first = await ingestDelivery(delivery(issueEvent), tables);
    expect(first.status).toBe("applied");
    // the ledger now holds this key; the unfiltered query returns it
    const again = await ingestDelivery(delivery(issueEvent), tables);
    expect(again.status).toBe("duplicate");
    expect(store.get("linear_events")?.length).toBe(1);
  });
});
