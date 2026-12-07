/**
 * linear: Linear webhooks in, and two Linear calls out.
 *
 * Inbound: the platform gateway verifies the `Linear-Signature` HMAC-SHA256 signature (scheme `linear`) and the extension
 * records issues, comments and projects in the project's own tables, one-way. The install's `enabled_event_types` setting
 * decides which event types are recorded; the others are acknowledged and counted. An hourly catch-up reads missed changes
 * and a daily purge trims the event ledger.
 *
 * Outbound: two operator routes, each one Linear GraphQL call through the platform's egress on the `linear-api` role: create
 * an issue and add a comment. The Linear connection is made for the install in the Console and added to the request by the
 * platform; the extension holds none. The sandbox function `host` serves the webhook path, the schedules, the status route
 * and the outbound routes.
 *
 * Schema (k9o_<proj_id>_ext_linear):
 *   - linear_events: event ledger (webhook deliveries keyed by sha256 of the signed raw body; outage catch-up rows keyed `catch-up:...`)
 *   - linear_issues, linear_projects, linear_comments: the recorded entities
 *   - linear_issue_people: the assignee and creator of an issue, by email
 *   - linear_rate_counters: calls made in a minute, for `outbound_api_rate_limit_per_minute`
 *   - linear_dropped_counts: one integer per event type that was acknowledged and dropped
 *
 * Error codes: LINEAR_* for the extension's own, K9O_* where the platform's meaning applies.
 * The slug is `linear`; the `k9o-` prefix is the repository name only.
 */

import type { ExternalEndpointDeclaration, Manifest, ScheduleDeclaration, WebhookIngressDeclaration } from "@k9o/extension-manifest";
import { MANIFEST_VERSION_V2_LAUNCH } from "@k9o/extension-manifest";

/**
 * LinearManifest extends Manifest with the per-path inbound webhook signature declaration.
 */
type LinearManifest = Manifest & {
  readonly webhook_ingress?: readonly WebhookIngressDeclaration[];
};

export const manifest: LinearManifest = {
  manifest_version: MANIFEST_VERSION_V2_LAUNCH,
  slug: "linear",
  name: "Linear",
  version: "1.4.4",
  publisher: {
    name: "Kilimanjaro",
    url: "https://kilimanjaro.dev"
  },
  description:
    "Records Linear issues, comments and projects from webhook deliveries in the project's own tables, and gives operators two Linear calls: create an issue and add a comment.",
  permissions: [
    {
      domain: "webhooks",
      action: "subscribe",
      qualifier: [
        "linear.issue.created",
        "linear.issue.updated",
        "linear.issue.removed",
        "linear.comment.created",
        "linear.comment.updated",
        "linear.comment.removed",
        "linear.project.created",
        "linear.project.updated",
        "linear.project.removed",
      ],
    },
    { domain: "tables", action: "read", qualifier: "_self" },
    { domain: "tables", action: "write", qualifier: "_self" },
    { domain: "tables", action: "schema", qualifier: "_self" },
    { domain: "egress", action: "authenticated_send", qualifier: ["linear-api"] },
  ],
  // The install's connected Linear account (OAuth). The catch-up reads with it and the two outbound routes create an issue
  // and add a comment with it; the scopes are exactly those three and no more (no update, no write). The platform holds the
  // credential and signs each send; the extension never sees it. The destination is api.linear.app only.
  requires: [
    {
      role: "linear-api",
      shape: "oauth2_authorization_code",
      credential_source: "install",
      issuer: "linear",
      destination_hosts: ["api.linear.app"],
      oauth: { provider: "linear", scopes: ["read", "issues:create", "comments:create"] },
    },
  ],
  // Read per call from this install's own settings (`GET /config`). The outbound routes and the ingest refuse when their
  // settings cannot be read. The settings that guard a control or widen what is read are protected: a change needs a fresh step-up.
  install_config: [
    {
      key: "catch_up_enabled",
      label: "Catch up after an outage",
      description: "Fetch the Linear changes missed while webhooks were not arriving and record them in the same ledger. It only reads from Linear.",
      type: "boolean",
      default: true,
      protected: true,
    },
    {
      key: "catch_up_first_run_lookback_hours",
      label: "First catch-up look-back (hours)",
      description: "How far back the very first catch-up reaches when the ledger holds no earlier event. Later runs resume from the last watermark.",
      type: "integer",
      default: 24,
      min: 1,
      max: 168,
      protected: true,
    },
    {
      key: "catch_up_overlap_minutes",
      label: "Catch-up overlap (minutes)",
      description: "Each run re-reads this far behind its watermark so nothing slips between runs. Duplicates are dropped by the ledger.",
      type: "integer",
      default: 60,
      min: 5,
      max: 240,
    },
    {
      key: "catch_up_max_pages_per_run",
      label: "Pages per catch-up run",
      description: "The most Linear pages one run reads. A run that reaches it stops and the next scheduled run continues.",
      type: "integer",
      default: 20,
      min: 1,
      max: 20,
      protected: true,
    },
    {
      key: "catch_up_max_entities_per_run",
      label: "Changes per catch-up run",
      description: "The most changed items one run reads. A run that reaches it stops and the next scheduled run continues.",
      type: "integer",
      default: 1000,
      min: 50,
      max: 1000,
      protected: true,
    },
    {
      key: "retention_days",
      label: "Event ledger retention (days)",
      description: "How long received Linear events are kept. Lowering it deletes older events at the next daily purge; raising it keeps them longer.",
      type: "integer",
      default: 90,
      min: 7,
      max: 365,
      protected: true,
    },
    {
      key: "enabled_event_types",
      label: "Recorded event types",
      description: "The Linear event types this extension records. A delivery of any other type is acknowledged and counted, and nothing is stored. Cycle and the other types outside the default are recorded only when listed.",
      type: "list",
      default: ["Issue", "Project", "Comment"],
      values: ["Issue", "IssueLabel", "Comment", "Project", "ProjectUpdate", "Cycle", "User", "Team"],
      value_labels: {
        Issue: "Issue changes",
        IssueLabel: "Issue label changes",
        Comment: "Comment activity",
        Project: "Project changes",
        ProjectUpdate: "Project status updates",
        Cycle: "Cycle changes",
        User: "Member changes",
        Team: "Team changes",
      },
      max_items: 8,
      protected: true,
    },
    {
      key: "outbound_api_rate_limit_per_minute",
      label: "Linear calls per minute",
      description: "The most Linear calls the create-issue and add-comment routes make for this install in one minute. Calls over the limit are refused without being sent. -1 turns the limit off.",
      type: "integer",
      default: 60,
      min: 1,
      max: 100000,
      sentinels: [-1],
      protected: true,
    },
  ],
  // Gateway verifies Linear-Signature (scheme `linear`) before dispatch; the extension
  // holds no signing secret. The scheme's own 300 s window (the signed body's `webhookTimestamp`,
  // checked at the gateway after the HMAC) belongs to the scheme, so NO replay-protection window is
  // declared here: the handler is idempotent on sha256 of the signed raw body.
  webhook_ingress: [
    {
      path: "/linear",
      signature_scheme: "linear",
      signature_header: "Linear-Signature",
      signing_secret_ref: "kibo://webhook-secrets/linear",
      enabled: true,
    },
  ] satisfies readonly WebhookIngressDeclaration[],
  // The scheduler calls the two `schedule` endpoints with an empty body: the outage catch-up hourly, the ledger purge daily.
  // Neither takes a min_role. `GET /sync/status` is the Console page's read of the ledger counts. The two POST routes are
  // operator routes: one Linear call each.
  external_endpoints: [
    {
      method: "POST",
      path: "/schedules/catch-up",
      auth: "schedule",
      description:
        "Called by the platform scheduler. Reads Linear changes since the last sweep (queries only) into the webhook ledger; refuses until Linear is connected.",
    },
    {
      method: "POST",
      path: "/schedules/ledger-purge",
      auth: "schedule",
      description:
        "Called daily by the platform scheduler. Deletes linear_events rows older than 90 days, in bounded batches; keeps the catch-up state row and the newest catch-up run row.",
    },
    {
      method: "GET",
      path: "/sync/status",
      auth: "operator-jwt",
      min_role: "PROJECT_VIEWER",
      description:
        "Sync state for the Console page: event counts per resource type and the catch-up's last run times, read from the project's own ledger. Makes no Linear call.",
    },
    {
      method: "POST",
      path: "/issues",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      description: "Create an issue from team_id, title and optional description and priority (0 to 4). One Linear call.",
    },
    {
      method: "POST",
      path: "/issues/:issue_id/comments",
      auth: "operator-jwt",
      min_role: "PROJECT_ADMIN",
      description: "Add a comment to an issue. One Linear call.",
    },
  ] satisfies readonly ExternalEndpointDeclaration[],
  schedules: [
    { name: "linear-catch-up", cron: "@hourly", invokes: "POST:/schedules/catch-up" },
    { name: "linear-ledger-purge", cron: "@daily", invokes: "POST:/schedules/ledger-purge" },
  ] satisfies readonly ScheduleDeclaration[],
  surfaces: {
    console: {
      // Console UI surfaces.
      // The Console frames one page for both routes (`bun run build:iframe` → static/iframe/console/); it picks the view from the path.
      routes: [
        "/extensions-admin/linear/install",
        "/extensions-admin/linear/orgs/:org_id/state",
      ],
      bundle: "./dist/console.js",
      iframe_path: "iframe/console/index.html",
    },
    // `function` names the sandbox function that hosts the webhook frame.
    runtime_api: { spec: "./openapi.yaml", function: "host" },
    background_logic: {
      runtime_tier: "wasm",
      functions: [
        {
          name: "host",
          runtime: "bun",
          tier: "sandbox",
          entry_point: "function/main.ts",
          description: "Hosts the verified Linear webhook frame; stateless, writes linear_* tables.",
        },
      ],
    },
  },
  schema: {
    tables: [
      "linear_events",
      "linear_issues",
      "linear_projects",
      "linear_comments",
      "linear_issue_people",
      "linear_rate_counters",
      "linear_dropped_counts",
    ],
    migrations: "./migrations/",
  },
  // Personal data, one entry per table. A Linear user id is never a subject or a stored value: a person is
  // stored as the email Linear returned (trimmed and lower-cased by personEmail in src/webhook.ts), or as null when
  // none came back. The issue's assignee and creator live in `linear_issue_people`, so erasing an address reaches both.
  personal_data: [
    {
      table: "linear_events",
      no_personal_data: true,
      reviewed_columns: [
        { name: "payload", reason: "ledgerPayload keeps type, action, organization id, the item id and the webhook timestamp only; the catch-up rows keep run ids, counts, timestamps and Linear page cursors; no actor, text or body" },
      ],
    },
    {
      table: "linear_issues",
      no_personal_data: true,
      reviewed_columns: [{ name: "label_ids", reason: "Linear label ids on the issue; no data about a person" }],
    },
    {
      table: "linear_issue_people",
      subject_kind: "contact",
      subject_column: "email",
      columns: [{ name: "email", class: "contact" }],
    },
    {
      table: "linear_projects",
      subject_kind: "contact",
      subject_column: "lead_email",
      columns: [
        { name: "lead_email", class: "contact" },
        { name: "description", class: "content" },
      ],
      reviewed_columns: [{ name: "team_ids", reason: "Linear team ids the project belongs to; no data about a person" }],
    },
    {
      table: "linear_comments",
      subject_kind: "contact",
      subject_column: "author_email",
      columns: [
        { name: "author_email", class: "contact" },
        { name: "body", class: "content" },
      ],
    },
    { table: "linear_rate_counters", no_personal_data: true },
    { table: "linear_dropped_counts", no_personal_data: true },
  ],
  // No pricing block: a flat_rate must be greater than zero and these connectors are free at launch; see the stripe manifest.
  attribution: {
    built_by: "kilimanjaro",
    featured: true,
  },
  listing: {
    tagline: "Linear issues, comments and projects, and two Linear calls.",
    description: `**Linear webhooks into your project's tables, and two Linear calls for operators.** The platform gateway verifies the \`Linear-Signature\` before the extension sees a delivery, and duplicate deliveries collapse to one event. The **Recorded event types** setting lists the event types that are recorded (Issue, Project and Comment by default); a delivery of any other type is acknowledged and counted, and nothing is stored for it.

Issues, comments and projects are recorded in the project's own tables (\`linear_issues\`, \`linear_comments\`, \`linear_projects\`), each organization isolated by composite primary key. The \`linear_events\` ledger keeps ids and types only, not the event body. A person is stored as the email Linear returned, or as nothing when it returned none; no Linear user id is kept. An item deleted in Linear does not delete its stored row.

Operators with the project role PROJECT_ADMIN can create an issue in a team and add a comment to an issue. Each route makes one Linear call through the platform's credential egress, with the \`linear-api\` connection you make for the install in the Console; this extension never holds it. A call is built only from the fields the route lists, and the answer carries ids, the issue identifier and the page address only. **Linear calls per minute** (60 by default, -1 for no limit) caps what this install sends; calls over the limit are refused without being sent.

The Linear connection asks for three permissions: read (the data the connected account can see), create issues and create comments. It cannot edit or delete anything in Linear. An install connected with read access only reconnects Linear to grant the two create permissions.

An hourly schedule fetches missed changes into the same tables, using queries only. Until the operator connects Linear, it refuses with \`LINEAR_CREDENTIAL_PATH_UNAVAILABLE\` and records nothing. A daily schedule purges \`linear_events\` rows older than the **Event ledger retention** setting (90 days by default) in bounded batches.`,
    documentation_url: "https://github.com/k9o-community/k9o-linear/docs/",
    categories_secondary: ["project-management", "productivity", "developer-tools"],
    keywords: ["linear", "issues", "projects", "project-management", "webhooks"],
    // app_icon_url, banner_url and preview_urls are not declared: the validator requires an https:// URL and the
    // `/brand/extensions/linear/...` paths are not one. Declare them with the real asset host once it exists.
  },
};
