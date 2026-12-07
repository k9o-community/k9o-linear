/**
 * ingestDelivery — the stateless webhook ingest the packaged function runs.
 *
 * Reached only for a delivery the platform gateway already verified
 * (`webhook_ingress[signature_scheme=linear]`); no signature is checked and no
 * signing secret is read here. The function holds no install state and no
 * module state (a function process may start cold): everything it needs is in
 * the delivery and the per-dispatch client's `tables`.
 *
 * Idempotency (gateway delivery is at-least-once, a throw is retried):
 *   - the key is `sha256:<hex>` of the signed RAW BODY, the same key
 *     `handleWebhook` uses. The gateway's `deliveryId` and the unsigned
 *     `Linear-Delivery` header are never identity or dedupe keys;
 *   - the ledger row in `linear_events` is written LAST, so a retry after a
 *     partial failure finds no ledger row and re-applies the entity upserts,
 *     which are idempotent on their composite primary keys;
 *   - a retry after full success finds the ledger row and returns `duplicate`.
 *
 * Deliberately NO freshness check on the body `createdAt`: Linear retries keep
 * the original timestamp, so an old `createdAt` is a legitimate retry.
 *
 * Not guaranteed here: ordering. Entity upserts are last-write-wins, so an
 * older event arriving late can overwrite a newer state until the entity is
 * next updated.
 *
 * Cycle events are ledgered only: this repo declares no cycles table.
 */
import { EVENT_TYPES } from "./settings.ts";
import {
  extractCommentRow,
  extractIssueRow,
  extractProjectRow,
  normaliseWebhook,
  sha256Hex,
  type NormalisedEvent,
} from "./webhook.ts";

/** The slice of `k9o.tables` this ingest uses (structural, so tests inject a fake). */
export type IngestTables = {
  upsert(
    tableName: string,
    row: Record<string, unknown>,
    opts?: { conflictTarget?: string[] },
  ): Promise<{ rowCount: number }>;
  query(
    tableName: string,
    filter?: Record<string, unknown>,
    opts?: { limit?: number },
  ): Promise<{ rows: Array<Record<string, unknown>> }>;
};

export type IngestDelivery = {
  deliveryId: string;
  body: string;
  json?: unknown;
};

export type IngestResult =
  | { status: "applied"; event_id: string; event_type: string; tables_written: string[] }
  | { status: "dropped"; event_type: string }
  | { status: "duplicate"; event_id: string }
  | { status: "ignored"; reason: string };

function parseBody(delivery: IngestDelivery): Record<string, unknown> | null {
  if (delivery.json !== null && typeof delivery.json === "object" && !Array.isArray(delivery.json)) {
    return delivery.json as Record<string, unknown>;
  }
  try {
    const parsed: unknown = JSON.parse(delivery.body);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // fall through: a signed body that is not a JSON object is acknowledged and ignored
  }
  return null;
}

/**
 * Returns the first row whose every filter column equals the requested value, else undefined.
 * Tolerates a gateway that ignores the filter (it can only miss a duplicate, never invent one); a missed duplicate is
 * harmless because entity upserts are idempotent. Not paged: with an ignored filter and limit 1 the returned row may
 * be an unrelated one, which then reads as "not seen" and the event is (re-)applied.
 */
export function rowWithKey(
  rows: Array<Record<string, unknown>>,
  filter: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const entries = Object.entries(filter);
  return rows.find((r) => entries.every(([k, v]) => r[k] === v));
}

export async function ingestDelivery(
  delivery: IngestDelivery,
  tables: IngestTables,
  nowMs: number = Date.now(),
): Promise<IngestResult> {
  const body = parseBody(delivery);
  if (body === null) return { status: "ignored", reason: "body is not a JSON object" };

  // Key on the signed raw body, exactly as handleWebhook does.
  const eventId = `sha256:${await sha256Hex(delivery.body)}`;
  const event: NormalisedEvent = { ...normaliseWebhook(eventId, body), receivedAtMs: nowMs };

  const seen = await tables.query("linear_events", { delivery_id: eventId }, { limit: 1 });
  if (rowWithKey(seen.rows, { delivery_id: eventId }) !== undefined) return { status: "duplicate", event_id: eventId };

  const written = await applyNormalisedEvent(event, eventId, tables, nowMs);

  return { status: "applied", event_id: eventId, event_type: event.eventType, tables_written: written };
}

/**
 * The write path shared by a webhook delivery and the outage catch-up: entity upserts first, the ledger row last
 * (the ledger row is the dedupe marker, so a failure part-way is re-applied by the retry). `writeEntities: false`
 * writes the ledger row only; the catch-up uses it for a fetched change an equal or newer stored row already covers.
 * Returns the tables written.
 */
export async function applyNormalisedEvent(
  event: NormalisedEvent,
  eventId: string,
  tables: IngestTables,
  nowMs: number,
  opts: { writeEntities?: boolean } = {},
): Promise<string[]> {
  const writeEntities = opts.writeEntities ?? true;
  const written: string[] = [];
  const stamp = new Date(nowMs).toISOString();

  const issue = writeEntities ? extractIssueRow(event) : null;
  if (issue !== null && issue.issueId !== "") {
    await tables.upsert(
      "linear_issues",
      {
        organization_id: issue.organizationId,
        issue_id: issue.issueId,
        identifier: issue.identifier,
        title: issue.title,
        description: issue.description,
        state_name: issue.stateName,
        priority: issue.priority,
        estimate: issue.estimate,
        team_id: issue.teamId,
        project_id: issue.projectId,
        label_ids: issue.labelIds,
        due_date: issue.dueDate,
        created_at_linear: issue.createdAtLinear,
        updated_at_linear: issue.updatedAtLinear,
        last_event_at: stamp,
      },
      { conflictTarget: ["organization_id", "issue_id"] },
    );
    written.push("linear_issues");
    // The people of an issue live in their own table keyed by email. A role is written even when Linear returned
    // no email (null), so an assignee who is removed or who has no email overwrites the earlier address.
    for (const [role, email] of [["assignee", issue.assigneeEmail], ["creator", issue.creatorEmail]] as const) {
      await tables.upsert(
        "linear_issue_people",
        { organization_id: issue.organizationId, issue_id: issue.issueId, role, email },
        { conflictTarget: ["organization_id", "issue_id", "role"] },
      );
    }
    written.push("linear_issue_people");
  }

  const project = writeEntities ? extractProjectRow(event) : null;
  if (project !== null && project.projectId !== "") {
    await tables.upsert(
      "linear_projects",
      {
        organization_id: project.organizationId,
        project_id: project.projectId,
        name: project.name,
        description: project.description,
        state: project.state,
        progress: project.progress,
        team_ids: project.teamIds,
        lead_email: project.leadEmail,
        created_at_linear: project.createdAtLinear,
        updated_at_linear: project.updatedAtLinear,
        last_event_at: stamp,
      },
      { conflictTarget: ["organization_id", "project_id"] },
    );
    written.push("linear_projects");
  }

  const comment = writeEntities ? extractCommentRow(event) : null;
  if (comment !== null && comment.commentId !== "") {
    await tables.upsert(
      "linear_comments",
      {
        organization_id: comment.organizationId,
        comment_id: comment.commentId,
        issue_id: comment.issueId,
        body: comment.body,
        author_email: comment.userEmail,
        edited: comment.edited,
        created_at_linear: comment.createdAtLinear,
        updated_at_linear: comment.updatedAtLinear,
        last_event_at: stamp,
      },
      { conflictTarget: ["organization_id", "comment_id"] },
    );
    written.push("linear_comments");
  }

  // The ledger row is the dedupe marker and goes last.
  await tables.upsert(
    "linear_events",
    {
      delivery_id: eventId,
      event_type: event.eventType,
      action: event.action,
      organization_id: event.organizationId,
      payload: ledgerPayload(event.payload),
      received_at: stamp,
    },
    { conflictTarget: ["delivery_id"] },
  );
  written.push("linear_events");
  return written;
}

/**
 * What the dedupe ledger keeps of an event: ids and types only, never the body. The body holds issue descriptions,
 * comment text, the actor and the previous-value snapshot, and the ledger is plain operational storage with no
 * retention. The entity tables that need a field keep that field themselves.
 */
export function ledgerPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const data = payload["data"];
  const d = data !== null && typeof data === "object" ? (data as Record<string, unknown>) : {};
  const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    type: str(payload["type"]),
    action: str(payload["action"]),
    organizationId: str(payload["organizationId"]),
    data_id: str(d["id"]),
    webhookTimestamp: num(payload["webhookTimestamp"]),
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// The `enabled_event_types` setting.

/** One row per event type: an integer count of deliveries acknowledged and dropped. No row per delivery, no content. */
export const DROPPED_TABLE = "linear_dropped_counts";
/** The key for a type that is not one of the eight, so a signed body naming any other type can never add a row per value. */
export const OTHER_EVENT_KEY = "other";

/** The install's enabled event types, or `undefined` when its settings could not be read. */
export type EnabledEventTypesReader = () => Promise<readonly string[] | undefined>;

/**
 * `ingestDelivery` behind the install's `enabled_event_types` setting. The gateway has already verified the signature; this
 * function holds no secret. An event type that is not listed is acknowledged and dropped: nothing is written to any table
 * except the integer count in `linear_dropped_counts`. The type is the signed body's `type`, because that is what the setting
 * names. When the setting cannot be read this throws before anything is written, so the gateway retries.
 */
export async function ingestWithSettings(
  delivery: IngestDelivery,
  tables: IngestTables,
  readEnabled: EnabledEventTypesReader,
  nowMs: number = Date.now(),
): Promise<IngestResult> {
  const enabled = await readEnabled();
  if (enabled === undefined) throw new Error("settings_unavailable: the install settings could not be read; the delivery was not recorded");
  const body = parseBody(delivery);
  // A signed body that is not a JSON object is acknowledged and ignored, as before.
  if (body === null) return ingestDelivery(delivery, tables, nowMs);
  const label = typeof body["type"] === "string" ? body["type"] : undefined;
  if (label !== undefined && enabled.includes(label)) return ingestDelivery(delivery, tables, nowMs);

  const key = label !== undefined && (EVENT_TYPES as readonly string[]).includes(label) ? label : OTHER_EVENT_KEY;
  const { rows } = await tables.query(DROPPED_TABLE, { event_type: key }, { limit: 1 });
  const row = rowWithKey(rows, { event_type: key });
  const before = row === undefined ? 0 : Number(row["count"]);
  await tables.upsert(DROPPED_TABLE, { event_type: key, count: (Number.isInteger(before) && before >= 0 ? before : 0) + 1 }, { conflictTarget: ["event_type"] });
  return { status: "dropped", event_type: key };
}
