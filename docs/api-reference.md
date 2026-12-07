# Linear API reference

Every route, table, setting and error that the packaged function of Linear serves. For orientation, see the [README](README.md).

The packaged function serves the webhook ingress `/linear`, the status read `GET /sync/status`, two operator routes that each make one Linear call, and two scheduler-only routes. The base URL of the routes is `<gateway-url>/@<project-slug>/extensions/linear/api`. The placeholders are in the [README](README.md#8-placeholders).

## Contents

1. [Functions](#1-functions)
2. [Routes and webhooks](#2-routes-and-webhooks)
3. [Tables](#3-tables)
4. [Schedules](#4-schedules)
5. [Settings](#5-settings)
6. [Events the extension writes](#6-events-the-extension-writes)
7. [Errors](#7-errors)

## 1. Functions

### `host`

One sandbox function (runtime `bun`, entry `function/main.ts`) that serves the webhook frame for `/linear`, the schedules, the status read and the two operator routes. It holds no install state, no signing secret and no Linear credential. It builds a tables client from each dispatch and reads the install's settings per call.

| | |
|---|---|
| Called by | the gateway (webhook), the platform scheduler, an operator |
| Needs | the role each route lists in section 2; it acts in the project that owns the install |
| Idempotent | per route; see sections 2 and 4 |
| Limits | an operator request body is at most 1 MiB |

**Input**: the HTTP request of the route. **Output**: the answer of the route. **Errors**: section 7.

## 2. Routes and webhooks

### `POST /linear` (webhook ingress)

Handle method: `webhooks.receive`

Records one Linear webhook delivery that the gateway has verified.

| | |
|---|---|
| Called by | the platform gateway, after it verifies `Linear-Signature` (scheme `linear`, secret reference `kibo://webhook-secrets/linear`) |
| Needs | a delivery the gateway verified; the extension verifies nothing itself |
| Idempotent | yes (key: `sha256:<hex>` of the signed raw body, kept in `linear_events` with no expiry) |
| Limits | none declared by the extension |

**Input**: the Linear webhook body, a JSON object. Fields read: `type`, `action`, `organizationId`, `createdAt`, `webhookTimestamp`, `data`, `updatedFrom`. `type` is one of `Issue`, `IssueLabel`, `Comment`, `Project`, `ProjectUpdate`, `Cycle`, `User`, `Team`; any other value is ledgered as `unknown`. `action` is `create`, `update` or `remove`; any other value is ledgered as `unknown`.

Fields read from `data`:

| Type | Fields |
|---|---|
| `Issue` | `id`, `identifier`, `title`, `description`, `state.name`, `priority`, `estimate`, `team.id`, `project.id`, `assignee.email`, `creator.email`, `labels.nodes[].id`, `dueDate`, `createdAt`, `updatedAt` |
| `Project` | `id`, `name`, `description`, `state`, `progress`, `teams.nodes[].id`, `lead.email`, `createdAt`, `updatedAt` |
| `Comment` | `id`, `issue.id`, `body`, `user.email`, `edited`, `createdAt`, `updatedAt` |

**Output**: the function returns one of these results, which acknowledges the delivery.

| `status` | Other fields | Meaning |
|---|---|---|
| `applied` | `event_id`, `event_type`, `tables_written` | Entity rows (if any) and the ledger row were written. |
| `duplicate` | `event_id` | A ledger row with that key exists; nothing was written. |
| `ignored` | `reason` | The signed body is not a JSON object (`reason` is `body is not a JSON object`). Nothing was written. |

An entity row is written only when the `data.id` is not empty. The gateway turns this result into the HTTP answer to Linear; `openapi.yaml` describes that answer as `{ event_id, processed }`.

**Errors**: the function raises none for a malformed event. A throw from a table write is retried from the gateway outbox. A signature the gateway refuses never reaches the extension.

### `GET /sync/status` (Console)

Handle method: `sync.status`

Counts the ledger rows per event type for the Console page. It makes no Linear call and returns no payload, cursor or person.

| | |
|---|---|
| Called by | the Console page, as the operator |
| Needs | an operator token with role `PROJECT_VIEWER` or above |
| Idempotent | yes (read only) |
| Limits | at most 1000 ledger rows are read |

**Input**

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `installationId` | string (query) | yes | none | The Linear organization id the page shows. At least 1 character. |

**Output** (`200`)

| Field | Type | Notes |
|---|---|---|
| `installation_id`, `account_id` | string | The organization id. |
| `last_sync_started_at` | integer | Epoch seconds the open catch-up sweep began; absent when none is open. |
| `last_sync_completed_at` | integer | Epoch seconds the catch-up last finished a sweep; absent before the first. |
| `per_resource` | array | One entry per event type with rows: `resource_type` (string), `last_cursor` (string, always empty), `events_consumed` (integer) and `last_event_at` (integer, epoch seconds of the newest row). Empty when the ledger holds nothing. The catch-up's state and run rows are not counted. |
| `count_cap` | integer | `1000`. |
| `approximate` | boolean | True when the cap was reached. |

**Example**: `snippets/illustrative/quick-start.ts`

**Example, curl**: `snippets/illustrative/quick-start.sh`

**Errors**

| Code | Status | When | What to do |
|---|---|---|---|
| `invalid_request` | 400 | `installationId` is missing or blank. | Send the organization id. |

### `POST /issues`

Handle method: `issues.create`

Create an issue in Linear with one `issueCreate` call (a fixed GraphQL document; the values go in variables).

| | |
|---|---|
| Called by | operator |
| Needs | an operator token with role `PROJECT_ADMIN`; the `linear-api` connection bound to the install |
| Idempotent | no; one Linear call each, nothing is retried |
| Limits | `outbound_api_rate_limit_per_minute` calls a minute (default 60); 1 MiB body |

**Input**

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `team_id` | string | yes | none | A lower-case UUID. |
| `title` | string | yes | none | 1 to 255 characters. |
| `description` | string | no | none | 1 to 65536 characters. |
| `priority` | integer | no | none | 0 to 4. |

Every other field, including an assignee, project, labels, a due date, an estimate, `host` or `url`, is ignored.

**Output** (`201`)

| Field | Type | Notes |
|---|---|---|
| `id` | string | Present only when it has the expected form. |
| `identifier` | string | For example `ENG-42`. Present only when it has the expected form. |
| `url` | string | The issue's Linear page address. Present only when it has the expected form. |

**Errors**: [section 7](#7-errors), the rows for operator routes.

**Example**: `snippets/illustrative/create-issue.ts`

**Example, curl**: `snippets/illustrative/create-issue.sh`

### `POST /issues/:issue_id/comments`

Handle method: `issues.comment`

Add a comment to an issue with one `commentCreate` call.

| | |
|---|---|
| Called by | operator |
| Needs | an operator token with role `PROJECT_ADMIN`; the `linear-api` connection bound to the install |
| Idempotent | no; one Linear call each, nothing is retried |
| Limits | `outbound_api_rate_limit_per_minute` calls a minute (default 60); 1 MiB body |

**Input**

| Field | Type | Required | Default | Notes |
|---|---|---|---|---|
| `issue_id` | string (path) | yes | none | A lower-case UUID. It goes into a GraphQL variable, never into a path; anything else is `400` before any call. |
| `body` | string | yes | none | 1 to 65536 characters. A parent comment id is ignored. |

**Output** (`201`)

| Field | Type | Notes |
|---|---|---|
| `id` | string | The comment id. |
| `url` | string | The comment's Linear page address. |

**Errors**: [section 7](#7-errors), the rows for operator routes.

Both operator routes read the settings first (`503` `settings_unavailable` when they cannot be read) and take the per-minute count (`429` `K9O_RATE_LIMITED` over the limit, `503` `rate_counter_unavailable` when the counter cannot be read or written). Nothing is sent on any refusal. Linear's own error text is never passed on.

## 3. Tables

Seven tables exist after the migrations (`migrations/20260516000001_init.up.sql` creates them; `20261116222000_drop_unwritten_tables` drops `linear_teams`; `20261116233000_personal_data_rulings` drops `linear_sync_state`, which nothing wrote, drops every Linear user id column, and adds `linear_issue_people`; `20261126100700_linear_outbound_counters` adds `linear_rate_counters` and `linear_dropped_counts`), in the project's extension schema. Primary keys are composite with `organization_id` where the table is per-organization, so organizations do not collide. Only `linear_events` has a retention rule (the daily purge). The extension holds `tables` permissions `create`, `read`, `write` and `schema` on its own tables only.

### `linear_events`

The ledger. One row per accepted delivery. Primary key `delivery_id`. Indexes: `(organization_id, received_at DESC)` and `(event_type, action, received_at DESC)`.

| Column | Type | Notes |
|---|---|---|
| `delivery_id` | text, not null | `sha256:<hex>` of the signed raw body. |
| `event_type` | text, not null | `Issue`, `Comment`, `Project`, `IssueLabel`, `ProjectUpdate`, `Cycle`, `User`, `Team` or `unknown`. |
| `action` | text, not null | `create`, `update`, `remove` or `unknown`. |
| `organization_id` | text, not null | Empty when the body has none. |
| `payload` | jsonb, not null | Exactly `type`, `action`, `organizationId`, `data_id`, `webhookTimestamp`; each is `null` when absent or of the wrong type. Never the body. |
| `received_at` | timestamptz, not null | When the extension applied it. |

### `linear_issues`

Primary key `(organization_id, issue_id)`. Indexes on team and state, project and identifier. No assignee or creator column: they are rows of `linear_issue_people`.

| Column | Type | Notes |
|---|---|---|
| `organization_id`, `issue_id` | text, not null | |
| `identifier` | text, not null | For example `ENG-42`. |
| `title` | text, not null | |
| `description` | text, not null | Default empty. |
| `state_name` | text, not null | |
| `priority` | integer, not null | Default 0: 0 none, 1 urgent, 2 high, 3 medium, 4 low. |
| `estimate` | numeric | Null when unset. |
| `team_id` | text, not null | |
| `project_id` | text | Null when none. |
| `label_ids` | jsonb, not null | Array of label ids, default `[]`. |
| `due_date` | text | `YYYY-MM-DD` or null. |
| `created_at_linear`, `updated_at_linear` | timestamptz | From the event. |
| `last_event_at` | timestamptz, not null | When the extension applied the last event. |

### `linear_projects`

Primary key `(organization_id, project_id)`. Index on `(organization_id, state)`.

| Column | Type | Notes |
|---|---|---|
| `organization_id`, `project_id` | text, not null | |
| `name` | text, not null | |
| `description` | text, not null | Default empty. |
| `state` | text, not null | Linear's project state, such as `started` or `completed`. |
| `progress` | numeric, not null | Default 0; a fraction from 0 to 1. |
| `team_ids` | jsonb, not null | Default `[]`. |
| `lead_email` | text | The email Linear returned for the lead, trimmed and lower-cased; null when none came back. |
| `created_at_linear`, `updated_at_linear`, `last_event_at` | timestamptz | As `linear_issues`. |

### `linear_comments`

Primary key `(organization_id, comment_id)`. Index on `(organization_id, issue_id, created_at_linear DESC)`.

| Column | Type | Notes |
|---|---|---|
| `organization_id`, `comment_id` | text, not null | |
| `issue_id` | text, not null | |
| `body` | text, not null | The comment text. |
| `author_email` | text | The email Linear returned for the author, trimmed and lower-cased; null when none came back. |
| `edited` | boolean, not null | Default false. |
| `created_at_linear`, `updated_at_linear`, `last_event_at` | timestamptz | As `linear_issues`. |

### `linear_issue_people`

Primary key `(organization_id, issue_id, role)`. One row per role (`assignee`, `creator`) of each issue that was recorded.

| Column | Type | Notes |
|---|---|---|
| `organization_id`, `issue_id`, `role` | text, not null | `role` is `assignee` or `creator`. |
| `email` | text | The email Linear returned for that person, trimmed and lower-cased; null when none came back or the issue has no one in the role. |

Linear's webhook person object carries an email only sometimes; the event's `actor` stands in when the person is the actor. No Linear user id is stored anywhere.

### `linear_rate_counters`

`minute_bucket` (bigint, primary key: whole minutes since the epoch) and `count` (integer). The calls the two operator routes made in that minute; the previous minute's row is removed on the next call. No personal data.

### `linear_dropped_counts`

`event_type` (text, primary key: one of the eight types, or `other`) and `count` (integer). Deliveries acknowledged and dropped because their type is not in `enabled_event_types`. No row per delivery, no content, no personal data.

## 4. Schedules

The manifest declares two schedules. Both call a scheduler-only route with an empty body; any other caller gets the 404 an undeclared path gets, and neither route takes a minimum role. No time zone is declared; `@hourly` and `@daily` are the platform scheduler's.

### `linear-catch-up`

Cron `@hourly`; route `POST /schedules/catch-up`. Reads what changed in Linear since the last sweep and writes it through the webhook ledger path, so an outage leaves no gap.

Handle method: `sync.catchUp`

| | |
|---|---|
| Called by | schedule |
| Needs | the `linear-api` connection bound to the install, and **Catch up after an outage** on |
| Idempotent | yes (ledger ids `catch-up:<Type>:<id>:<updatedAt>` are unique per change) |
| Limits | 20 pages or 1000 changes per run by default (settings, up to 20 and 1000) |

What it does: it sends queries only, never a mutation, one GraphQL request each through the platform with the install's credential (role `linear-api`, OAuth; the manifest grants `egress` `authenticated_send` for that role alone). It starts at the last sweep's `updatedAt` high-water mark minus the overlap (60 minutes by default), and the first run looks back **First catch-up look-back** hours (24 by default). It writes ledger rows `catch-up:<Type>:<id>:<updatedAt>`, run rows `catch-up:<runId>` and the state row `catch-up:state`, all in `linear_events`. It stops on a Linear rate-limit response and resumes after the reset.

When Linear is not connected, the platform refuses the send and the route answers `503` `LINEAR_CREDENTIAL_PATH_UNAVAILABLE`; it fetches nothing and records no run. `details.refusal` names the platform's refusal and `details.retryable` says whether the next run can succeed.

| `details.refusal` | `details.retryable` | Meaning |
|---|---|---|
| `not_connected`, `reauthorization_required`, `revoked_by_vendor` | `false` | An operator must reconnect Linear. |
| `install_oauth_unavailable`, `reveal_failed`, `key_rotation_in_progress` | `true` | The platform's credential store was unavailable; the next run tries again. |

When **Catch up after an outage** is off, the run answers `200` with `status` `disabled` and does nothing.

### `linear-ledger-purge`

Cron `@daily`; route `POST /schedules/ledger-purge`. Deletes `linear_events` rows whose `received_at` is older than the **Event ledger retention** setting (90 days until changed); skipped (`retention_unavailable`) when the setting is unreadable or invalid.

Handle method: `sync.purge`

| | |
|---|---|
| Called by | schedule |
| Needs | nothing beyond the scheduler; it acts in the project that owns the install |
| Idempotent | yes (a repeat deletes only what is still older than the cutoff) |
| Limits | at most 5 batches of 1000 rows per run |

**Run details**

Rows are deleted oldest first, in at most 5 batches of up to 1,000 rows per run. The run never deletes the catch-up state row (`catch-up:state`) or the newest catch-up run row (`catch-up:<runId>`), and never deletes a row whose `received_at` is missing or not a date. The delete repeats the cutoff, so a row that changed after it was read is not removed. The entity tables are not purged.

The 200 response carries these keys:

| Key | Type | Meaning |
|---|---|---|
| `status` | string | `complete`, `skipped` (see below), or `partial` when the batch limit was reached with rows older than the cutoff still present; the next daily run continues. |
| `retention_days` | integer | The age in days used for the cutoff (absent when the run is skipped). |
| `retention_source` | string | `default` (the setting was never changed) or `configured`. |
| `cutoff` | string | UTC time; rows received before it are eligible. |
| `deleted` | integer | Rows deleted in this run. |
| `batches` | integer | Delete batches run. |
| `remaining` | boolean | Whether rows older than the cutoff remain. |

If the Event ledger retention setting cannot be read, or is not a whole number from 7 to 365, the run is skipped: it deletes nothing and answers 200 with `status` `skipped`, `reason` `retention_unavailable` (the same code whether the read failed or the value is invalid), `message` and `deleted` 0. It does not fall back to 90 days; the 90-day default applies only when the setting was never changed and the read succeeded.

If a query or the delete call fails, or the delete call is not available, the run stops, deletes nothing further and returns 502 `LINEAR_LEDGER_PURGE_FAILED` with `details` carrying `deleted` and `batches` so far.

## 5. Settings

Eight install settings, declared in the manifest and read per call from the install's own configuration. A request body never supplies one. A project administrator changes them in the install settings, and a change applies to the next call or run. A protected setting needs a fresh step-up to change. The outbound routes and the ingest refuse when their settings cannot be read; the catch-up uses the declared defaults. The purge uses the default only for a setting that was never changed; when the setting cannot be read or is out of range, the purge deletes nothing that day.

### `enabled_event_types`

Label **Recorded event types**. Type list of string. Default `Issue`, `Project`, `Comment`. Range any of `Issue`, `IssueLabel`, `Comment`, `Project`, `ProjectUpdate`, `Cycle`, `User`, `Team`. Protected: yes. Read by the `/linear` ingest. A change takes effect for the next call or run.

### `outbound_api_rate_limit_per_minute`

Label **Linear calls per minute**. Type integer. Default 60. Range 1 to 100000, or -1 for no limit. Protected: yes. Read by `POST /issues`, `POST /issues/:issue_id/comments`. A change takes effect for the next call or run.

### `retention_days`

Label **Event ledger retention**. Type integer. Default 90. Range 7 to 365. Protected: yes. Read by the daily ledger purge. A change takes effect for the next call or run.

### `catch_up_enabled`

Label **Catch up after an outage**. Type boolean. Default true. Range true or false. Protected: yes. Read by the catch-up. A change takes effect for the next call or run.

### `catch_up_first_run_lookback_hours`

Label **First catch-up look-back**. Type integer. Default 24. Range 1 to 168 (hours). Protected: yes. Read by the catch-up. A change takes effect for the next call or run.

### `catch_up_overlap_minutes`

Label **Catch-up overlap**. Type integer. Default 60. Range 5 to 240 (minutes). Protected: no. Read by the catch-up. A change takes effect for the next call or run.

### `catch_up_max_pages_per_run`

Label **Pages per catch-up run**. Type integer. Default 20. Range 1 to 20. Protected: yes. Read by the catch-up. A change takes effect for the next call or run.

### `catch_up_max_entities_per_run`

Label **Changes per catch-up run**. Type integer. Default 1000. Range 50 to 1000. Protected: yes. Read by the catch-up. A change takes effect for the next call or run.

A delivery whose type is not listed in `enabled_event_types` is acknowledged and counted in `linear_dropped_counts` (one row per type; a type outside the eight counts under `other`); nothing else is stored.

## 6. Events the extension writes

The function writes no audit or platform event. The manifest declares a `webhooks` `subscribe` permission for `linear.issue.created`, `linear.issue.updated`, `linear.issue.removed`, `linear.comment.created`, `linear.comment.updated`, `linear.comment.removed`, `linear.project.created`, `linear.project.updated` and `linear.project.removed`; the function emits none of them.

## 7. Errors

An error from an operator route has the form `{ "error": { "code", "message", "context" } }`. The ingress returns no error status for a delivery it can read; a failed table write throws and the gateway retries the delivery.

| Code | Status | When | What to do |
|---|---|---|---|
| `INVALID_REQUEST_BODY` | 400 | The body is not a JSON object, or a field is missing, too long or not valid (including an `:issue_id` that is not a lower-case UUID). | Fix the request. Nothing was sent. |
| `invalid_request` | 400 | `GET /sync/status` without a usable `installationId`. | Send the organization id. |
| `LINEAR_GRAPHQL_QUERY_INVALID` | 400 | Linear refused the request. | Check the ids and values. |
| `OPERATOR_REQUIRED` | 401 | No signed-in operator. | Sign in. |
| `FORBIDDEN` | 403 | The operator lacks `PROJECT_ADMIN`. | Use an admin token. |
| `LINEAR_ISSUE_NOT_FOUND` | 404 | Linear could not find the issue or team. | Check the id. |
| `K9O_STATE_CONFLICT`, reason `credential_not_bound` | 409 | The `linear-api` role is not bound to the install. | Connect Linear in the Console. Nothing was sent. |
| `REQUEST_TOO_LARGE` | 413 | The body is over 1 MiB. | Send less. |
| `K9O_RATE_LIMITED` | 429 | The install's per-minute limit is reached. | Wait a minute or raise the setting. Nothing was sent. |
| `LINEAR_LEDGER_PURGE_FAILED` | 502 | The purge stopped on a failed query or delete; `details` holds `deleted` and `batches` so far. | The next daily run continues. |
| `K9O_UPSTREAM_UNAVAILABLE` | 502 | Linear could not be reached or answered with any other error; `context.status` holds the Linear status only. | Try again later. |
| `LINEAR_API_RATE_LIMITED` | 503 | Linear answered 429 or a rate-limit code. | Wait, then call again. Nothing is retried. |
| `LINEAR_CREDENTIAL_PATH_UNAVAILABLE` | 503 | The catch-up ran while Linear is not connected; reasons in section 4. | Reconnect Linear when `details.retryable` is `false`. |
| `settings_unavailable`, `rate_counter_unavailable` | 503 | The install settings or the call counter could not be read or written. Nothing was sent. | Try again; review the install settings. |

A retry can succeed for `429`, `502` and `503` once the cause passes. It cannot for `400`, `401`, `403`, `404`, `409` and `413` until the request, role or connection is corrected. `LINEAR_TOKEN_REFRESH_FAILED` is defined in the source and no route returns it.
