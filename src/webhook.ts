/**
 * k9o-linear — webhook receiver.
 *
 * Linear signs webhooks with HMAC-SHA256 over the raw request body
 * (Linear-Signature header). The platform gateway verifies that signature
 * BEFORE dispatch (webhook_ingress scheme `linear`); this module never sees a
 * signing secret and verifies nothing.
 *
 * After the HMAC check the gateway refuses a delivery whose signed body
 * `webhookTimestamp` (Unix ms) is more than 300 s from now (`timestamp_stale`;
 * a missing or non-numeric value is refused as `unsupported_body`), so only a replay inside that
 * window can verify again, and a byte-identical one does. Idempotency therefore
 * keys on sha256:<hex> of the signed raw body; the `Linear-Delivery` header is
 * unsigned and trace-only. (The body carries `webhookId`, which names the
 * subscription, and `webhookTimestamp`, neither unique per delivery.) The
 * extension keeps no freshness check of its own.
 *
 * No freshness check is applied to the body `createdAt`: Linear retries keep
 * the original timestamp, so an old event is a legitimate retry. The packaged
 * ingestDelivery rejects nothing as stale.
 *
 * Event type is on `body.type` ("Issue" | "Comment" | "Project" | ...).
 * Action is on `body.action` ("create" | "update" | "remove").
 * The `body.data` object carries the changed entity; `body.updatedFrom` carries
 * the previous-value snapshot for "update" actions.
 *
 * GraphQL error envelope (for outbound API calls, not webhooks):
 *   { errors: [{ message, extensions: { code, path } }] }
 */

export type LinearEventType =
  | "Issue"
  | "IssueLabel"
  | "Comment"
  | "Project"
  | "ProjectUpdate"
  | "Cycle"
  | "User"
  | "Team"
  | "unknown";

export type LinearAction = "create" | "update" | "remove" | "unknown";

export type NormalisedEvent = {
  eventType: LinearEventType;
  action: LinearAction;
  /**
   * Idempotency key (linear_events primary key): `sha256:<hex>` of the signed raw body. Never a
   * header: the gateway only bounds the signed `webhookTimestamp` to 300 s of now, so a
   * byte-identical replay inside that window verifies again and must collapse to one key.
   * Linear's own retries resend the same bytes.
   */
  deliveryId: string;
  /** Linear-Delivery header, tracing only. UNSIGNED: never an identity or dedupe key. */
  deliveryHeader?: string;
  organizationId: string;
  /** ISO timestamp from payload.createdAt — used for replay-window check. */
  createdAt: string;
  /** `body.data` — the affected entity snapshot. */
  data: Record<string, unknown>;
  /** `body.updatedFrom` — previous-value snapshot for update actions (may be absent). */
  updatedFrom: Record<string, unknown> | null;
  /** Raw webhook body — preserved verbatim for the event ledger. */
  payload: Record<string, unknown>;
  receivedAtMs: number;
};

const KNOWN_EVENT_TYPES = new Set<string>([
  "Issue",
  "IssueLabel",
  "Comment",
  "Project",
  "ProjectUpdate",
  "Cycle",
  "User",
  "Team",
]);

const KNOWN_ACTIONS = new Set<string>(["create", "update", "remove"]);

/** sha256 of a string, lower-case hex. */
export async function sha256Hex(data: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(data));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * normaliseWebhook — convert a gateway-verified webhook body into a NormalisedEvent.
 *
 * `deliveryKey` becomes `deliveryId`, the idempotency key: callers pass
 * `sha256:<hex>` of the signed raw body. Never pass the unsigned
 * `Linear-Delivery` header here.
 */
export function normaliseWebhook(
  deliveryKey: string | undefined,
  body: Record<string, unknown>,
): NormalisedEvent {
  const rawType = String(body["type"] ?? "");
  const eventType: LinearEventType = (KNOWN_EVENT_TYPES.has(rawType) ? rawType : "unknown") as LinearEventType;

  const rawAction = String(body["action"] ?? "");
  const action: LinearAction = (KNOWN_ACTIONS.has(rawAction) ? rawAction : "unknown") as LinearAction;

  // No webhookId fallback: it identifies the webhook subscription, not a delivery.
  const deliveryId = (deliveryKey ?? "").trim();
  const organizationId = String(body["organizationId"] ?? "");
  const createdAt = String(body["createdAt"] ?? "");
  const data = (body["data"] as Record<string, unknown> | undefined) ?? {};
  const updatedFrom = (body["updatedFrom"] as Record<string, unknown> | undefined) ?? null;

  return {
    eventType,
    action,
    deliveryId,
    organizationId,
    createdAt,
    data,
    updatedFrom,
    payload: body,
    receivedAtMs: Date.now(),
  };
}

// ---------------------------------------------------------------------------
// Entity extractors — materialised row shapes
// ---------------------------------------------------------------------------

/**
 * The email Linear returned for a person, trimmed and lower-cased (the erasure subject), else null. A person object
 * carries `email` when Linear includes it; the webhook's `actor` carries the email of whoever caused the event, so it
 * stands in when the person IS the actor. A Linear user id is never kept: with no email the person is stored as null.
 */
export function personEmail(person: unknown, actor: unknown): string | null {
  const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
  if (!isObj(person)) return null;
  let raw: unknown = person["email"];
  if (typeof raw !== "string" && isObj(actor) && typeof person["id"] === "string" && person["id"] !== "" && actor["id"] === person["id"]) {
    raw = actor["email"];
  }
  if (typeof raw !== "string") return null;
  const email = raw.trim().toLowerCase();
  return email === "" ? null : email;
}

export type IssueRow = {
  organizationId: string;
  issueId: string;
  identifier: string;
  title: string;
  description: string;
  stateName: string;
  priority: number;
  estimate: number | null;
  teamId: string;
  projectId: string | null;
  /** Email Linear returned for the assignee / creator; null when none came back. */
  assigneeEmail: string | null;
  creatorEmail: string | null;
  labelIds: string[];
  dueDate: string | null;
  createdAtLinear: string | null;
  updatedAtLinear: string | null;
  lastEventAtMs: number;
};

export function extractIssueRow(event: NormalisedEvent): IssueRow | null {
  if (event.eventType !== "Issue") return null;
  const d = event.data;
  const state = d["state"] as Record<string, unknown> | undefined;
  const team = d["team"] as Record<string, unknown> | undefined;
  const project = d["project"] as Record<string, unknown> | undefined;
  const assignee = d["assignee"] as Record<string, unknown> | undefined;
  const creator = d["creator"] as Record<string, unknown> | undefined;
  const labels = d["labels"] as { nodes?: unknown[] } | undefined;

  return {
    organizationId: event.organizationId,
    issueId: String(d["id"] ?? ""),
    identifier: String(d["identifier"] ?? ""),
    title: String(d["title"] ?? ""),
    description: String(d["description"] ?? ""),
    stateName: String(state?.["name"] ?? ""),
    priority: Number(d["priority"] ?? 0),
    estimate: d["estimate"] != null ? Number(d["estimate"]) : null,
    teamId: String(team?.["id"] ?? ""),
    projectId: project?.["id"] ? String(project["id"]) : null,
    assigneeEmail: personEmail(assignee, event.payload["actor"]),
    creatorEmail: personEmail(creator, event.payload["actor"]),
    labelIds: (labels?.nodes ?? []).map((l) => String((l as Record<string, unknown>)["id"] ?? "")),
    dueDate: d["dueDate"] ? String(d["dueDate"]) : null,
    createdAtLinear: d["createdAt"] ? String(d["createdAt"]) : null,
    updatedAtLinear: d["updatedAt"] ? String(d["updatedAt"]) : null,
    lastEventAtMs: event.receivedAtMs,
  };
}

export type ProjectRow = {
  organizationId: string;
  projectId: string;
  name: string;
  description: string;
  state: string;
  progress: number;
  teamIds: string[];
  leadEmail: string | null;
  createdAtLinear: string | null;
  updatedAtLinear: string | null;
  lastEventAtMs: number;
};

export function extractProjectRow(event: NormalisedEvent): ProjectRow | null {
  if (event.eventType !== "Project") return null;
  const d = event.data;
  const lead = d["lead"] as Record<string, unknown> | undefined;
  const teams = d["teams"] as { nodes?: unknown[] } | undefined;

  return {
    organizationId: event.organizationId,
    projectId: String(d["id"] ?? ""),
    name: String(d["name"] ?? ""),
    description: String(d["description"] ?? ""),
    state: String(d["state"] ?? ""),
    progress: Number(d["progress"] ?? 0),
    teamIds: (teams?.nodes ?? []).map((t) => String((t as Record<string, unknown>)["id"] ?? "")),
    leadEmail: personEmail(lead, event.payload["actor"]),
    createdAtLinear: d["createdAt"] ? String(d["createdAt"]) : null,
    updatedAtLinear: d["updatedAt"] ? String(d["updatedAt"]) : null,
    lastEventAtMs: event.receivedAtMs,
  };
}

export type CommentRow = {
  organizationId: string;
  commentId: string;
  issueId: string;
  body: string;
  userEmail: string | null;
  edited: boolean;
  createdAtLinear: string | null;
  updatedAtLinear: string | null;
  lastEventAtMs: number;
};

export function extractCommentRow(event: NormalisedEvent): CommentRow | null {
  if (event.eventType !== "Comment") return null;
  const d = event.data;
  const issue = d["issue"] as Record<string, unknown> | undefined;
  const user = d["user"] as Record<string, unknown> | undefined;

  return {
    organizationId: event.organizationId,
    commentId: String(d["id"] ?? ""),
    issueId: String(issue?.["id"] ?? ""),
    body: String(d["body"] ?? ""),
    userEmail: personEmail(user, event.payload["actor"]),
    edited: Boolean(d["edited"]),
    createdAtLinear: d["createdAt"] ? String(d["createdAt"]) : null,
    updatedAtLinear: d["updatedAt"] ? String(d["updatedAt"]) : null,
    lastEventAtMs: event.receivedAtMs,
  };
}

export type CycleRow = {
  organizationId: string;
  cycleId: string;
  teamId: string;
  /** Monotonically increasing cycle number within the team. */
  number: number;
  name: string | null;
  startsAt: string | null;
  endsAt: string | null;
  completedAt: string | null;
  progress: number;
  lastEventAtMs: number;
};

/**
 * extractCycleRow — materialise a Cycle event into a typed row.
 *
 * Active per the cycle_lifecycle_subscription_enabled feature flag.
 * Returns null for non-Cycle events.
 */
export function extractCycleRow(event: NormalisedEvent): CycleRow | null {
  if (event.eventType !== "Cycle") return null;
  const d = event.data;
  const team = d["team"] as Record<string, unknown> | undefined;

  return {
    organizationId: event.organizationId,
    cycleId: String(d["id"] ?? ""),
    teamId: String(team?.["id"] ?? ""),
    number: Number(d["number"] ?? 0),
    name: d["name"] != null ? String(d["name"]) : null,
    startsAt: d["startsAt"] ? String(d["startsAt"]) : null,
    endsAt: d["endsAt"] ? String(d["endsAt"]) : null,
    completedAt: d["completedAt"] ? String(d["completedAt"]) : null,
    progress: Number(d["progress"] ?? 0),
    lastEventAtMs: event.receivedAtMs,
  };
}

// ---------------------------------------------------------------------------
// GraphQL client helpers (outbound Linear API)
// ---------------------------------------------------------------------------

export type GraphQLError = {
  message: string;
  extensions?: {
    code?: string;
    path?: string[];
  };
};

export type GraphQLResponse<T> = {
  data: T | null;
  errors?: GraphQLError[];
};

/**
 * parseGraphQLResponse — unwrap a Linear GraphQL response.
 *
 * Throws if `errors[]` is non-empty, using the first error's message and code.
 * Returns `data` on success.
 */
export function parseGraphQLResponse<T>(raw: unknown): T {
  const r = raw as GraphQLResponse<T>;
  if (r.errors && r.errors.length > 0) {
    const first = r.errors[0];
    if (!first) throw new Error("Linear GraphQL: unknown error");
    const code = first.extensions?.["code"] ?? "UNKNOWN";
    throw new Error(`Linear GraphQL error [${code}]: ${first.message}`);
  }
  if (r.data == null) {
    throw new Error("Linear GraphQL: response missing data.");
  }
  return r.data;
}
