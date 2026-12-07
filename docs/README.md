# Linear

Linear receives Linear webhook deliveries and records issues, comments and projects in your project's own tables, and gives operators two Linear calls: create an issue and add a comment. It connects to Linear (linear.app). The platform gateway verifies the `Linear-Signature` before the extension sees a delivery, and the extension holds no Linear credential.

## Contents

1. [Quick start](#1-quick-start)
2. [What it does and does not do](#2-what-it-does-and-does-not-do)
3. [Requirements](#3-requirements)
4. [Install and configure](#4-install-and-configure)
5. [Troubleshooting](#5-troubleshooting)
6. [What it stores and where it sends data](#6-what-it-stores-and-where-it-sends-data)
7. [Limits](#7-limits)
8. [Placeholders](#8-placeholders)
9. [Where to go next](#9-where-to-go-next)

## 1. Quick start

1. Install the extension in your project ([section 4](#4-install-and-configure)).
2. Create a Linear webhook for Issue, Comment and Project events that posts to `<webhook-url>`, and register its signing secret at the platform under `kibo://webhook-secrets/linear` ([section 3](#3-requirements)).
3. Create or edit an issue in Linear. The gateway verifies the delivery and the extension writes a row in `linear_issues` and one in `linear_events`.
4. Install the client: `npm install @k9o/core`.

Call Linear through the extension's handle. This example creates an issue and reads the count of recorded events, and prints the refusal when a call is refused.

`snippets/illustrative/quick-start.ts`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```ts
import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const linear = k9o.extensions.get("linear");

try {
  // Create an issue, then read how many events the extension has recorded.
  const issue = await linear.issues.create({
    body: {
      team_id: "<team-id>",
      title: "Example issue",
      description: "Created through the extension.",
      priority: 3,
    },
  });
  console.log(`Created ${issue.identifier}: ${issue.url}`);

  const status = await linear.sync.status({ query: { installationId: "<linear-organization-id>" } });
  for (const resource of status.per_resource) {
    console.log(`${resource.resource_type}: ${resource.events_consumed} events${status.approximate ? " or more" : ""}`);
  }
} catch (error) {
  // A refused call, for example credential_not_bound or a rate limit, rejects. Nothing was sent to Linear.
  console.log(`Linear call refused: ${error instanceof Error ? error.message : error}`);
}
```

`snippets/illustrative/quick-start.sh`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```sh
# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Create an issue, then read how many events the extension has recorded.
curl -X POST "<gateway-url>/@<project-slug>/extensions/linear/api/issues" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
  "team_id": "<team-id>",
  "title": "Example issue",
  "description": "Created through the extension.",
  "priority": 3
}'

curl -X GET "<gateway-url>/@<project-slug>/extensions/linear/api/sync/status?installationId=<linear-organization-id>" \
  -H "Authorization: Bearer <operator-token>"
```

The [usage guide](usage-guide.md#4-create-an-issue-or-a-comment) creates an issue and comments on it. More files are in [snippets/](snippets/).

## 2. What it does and does not do

It does:

- Accept deliveries on the declared webhook path `/linear` once the gateway has verified them, and record each one once. A delivery is identified by the SHA-256 of its signed body, so the same bytes sent again are a duplicate.
- Upsert `Issue`, `Project` and `Comment` events into `linear_issues`, `linear_projects` and `linear_comments`, keyed by organization id and Linear id.
- Write a ledger row in `linear_events` for every accepted delivery of a recorded event type, including types it keeps no entity row for (`IssueLabel`, `ProjectUpdate`, `Cycle`, `User`, `Team`) when they are listed in the Recorded event types setting. A delivery of an unlisted type is acknowledged and counted in `linear_dropped_counts`, one integer per type, and nothing else is stored.
- Make two Linear calls for an operator with the project role `PROJECT_ADMIN`: `POST /issues` creates an issue and `POST /issues/:issue_id/comments` adds a comment. Each is one GraphQL call through the platform, on the `linear-api` role; the platform adds the credential and the extension holds none. The request is built from the fields the route lists, the answer carries ids, the issue identifier and the page address only, and the calls per minute are capped by the Linear calls per minute setting (60 by default, -1 for no limit; counted in `linear_rate_counters`).
- Answer the Console page's sync status. `GET /sync/status?installationId=<Linear organization id>` (operator session, role `PROJECT_VIEWER` or above) reads the `linear_events` ledger and returns event counts per type with the time of the newest row, plus the catch-up's last sweep start or finish time. It makes no Linear call, returns no payload, cursor or person, reads at most 1,000 ledger rows (`approximate` is true when that cap is reached), does not count the catch-up's state and run rows, and answers 200 with an empty list when the ledger holds nothing for the organization. A missing or blank `installationId` is 400 `invalid_request`.
- Purge the ledger daily. A scheduler-only route (`POST /schedules/ledger-purge`, schedule `linear-ledger-purge`, `@daily`) deletes `linear_events` rows whose `received_at` is older than the Event ledger retention setting (90 days until changed), oldest first, in at most 5 batches of up to 1,000 rows per run; if rows remain it says so and the next day's run continues. It never deletes the catch-up state row (`catch-up:state`) or the newest catch-up run row, and never deletes a row whose `received_at` is missing or not a date. If the setting cannot be read or is not a whole number from 7 to 365, the run is skipped and deletes nothing (200, status `skipped`, reason `retention_unavailable`). If a query or the delete fails it stops and returns 502 `LINEAR_LEDGER_PURGE_FAILED`. The entity tables (`linear_issues`, `linear_projects`, `linear_comments`, `linear_issue_people`) are not purged.
- Keep the people of an issue, project and comment as the email Linear returned (assignee, creator, project lead, comment author), trimmed and lower-cased; when no email comes back the person is stored as null. No Linear user id is stored.

It does not:

- Change or delete anything in Linear. The Linear connection asks for three permissions only: read, create issues and create comments. There is no route that updates an issue, project or cycle, none that sets an assignee, project or labels, and none that passes a caller's GraphQL document through.
- Read Linear except in the hourly outage catch-up (`POST /schedules/catch-up`, scheduler only), which sends queries to Linear's GraphQL API through the platform. Until the operator connects Linear and the platform holds the credential, the route refuses with 503 `LINEAR_CREDENTIAL_PATH_UNAVAILABLE`; it fetches nothing and records no run.
- Run an OAuth install, a backfill or a token rotation. The Console makes the Linear connection, and an install connected with read access only reconnects Linear to grant the two create permissions.
- Delete a stored row when an item is deleted in Linear. A `remove` event updates the row from the event data and leaves it.
- Keep events in order. Upserts are last-write-wins, so a late older event can overwrite a newer state until the next event for that item.
- Serve any operator route other than the status read and the two Linear calls (the external endpoints are the scheduler-only catch-up and ledger purge, `GET /sync/status`, `POST /issues` and `POST /issues/:issue_id/comments`).
- Check the signature itself or hold the signing secret. The gateway does both.

## 3. Requirements

- A Linear webhook for your organization, pointed at `<webhook-url>`, the gateway's address for the ingress path `/linear`, with the signing secret registered at the platform under the reference `kibo://webhook-secrets/linear`. Take both from your platform operator.
- Project tables for the extension's seven tables, created by its migrations. The extension holds the permissions `tables` create, read, write and schema on its own tables, `webhooks` subscribe for the nine `linear.*` events in the manifest, and `egress` authenticated send on the role `linear-api`.
- For the two Linear calls and the catch-up: the `linear-api` connection bound to the install in the Console, with the OAuth permissions `read`, `issues:create` and `comments:create`.
- An operator token with the role `PROJECT_ADMIN` for `POST /issues` and `POST /issues/:issue_id/comments`, and `PROJECT_VIEWER` or above for `GET /sync/status`.
- `@k9o/core`, the client the Quick start example imports and the usage guide uses for the table read.

## 4. Install and configure

The extension has no required setting. It declares eight install settings, read per call from the install's own configuration. A request body never sets one. Seven are protected: changing one needs a fresh step-up. The Catch-up overlap setting is not protected. A change applies to the next call or run.

| Setting (label) | Key | Type | Default | Range | Effect |
|---|---|---|---|---|---|
| Recorded event types | `enabled_event_types` | list | `Issue`, `Project`, `Comment` | any of `Issue`, `IssueLabel`, `Comment`, `Project`, `ProjectUpdate`, `Cycle`, `User`, `Team` | Only these types are recorded; others are acknowledged and counted. |
| Linear calls per minute | `outbound_api_rate_limit_per_minute` | integer | 60 | 1 to 100000, or -1 | Calls over the limit in a minute answer `429` `K9O_RATE_LIMITED`. -1 turns the limit off. |
| Event ledger retention | `retention_days` | integer | 90 | 7 to 365 | Age in days after which the daily purge deletes `linear_events` rows. |
| Catch up after an outage | `catch_up_enabled` | boolean | true | true, false | Turns the hourly catch-up on or off. |
| First catch-up look-back | `catch_up_first_run_lookback_hours` | integer | 24 | 1 to 168 | Hours the first catch-up reads back. |
| Catch-up overlap | `catch_up_overlap_minutes` | integer | 60 | 5 to 240 | Minutes each catch-up re-reads before the last sweep. Not protected. |
| Pages per catch-up run | `catch_up_max_pages_per_run` | integer | 20 | 1 to 20 | Most pages one run reads. |
| Changes per catch-up run | `catch_up_max_entities_per_run` | integer | 1000 | 50 to 1000 | Most changes one run reads. |

Connect Linear in the Console to bind the `linear-api` credential. An install connected with read access only reconnects Linear to grant the two create permissions.

## 5. Troubleshooting

| You see | Cause | Fix |
|---|---|---|
| Nothing recorded after a Linear event | The gateway refused the signature, or the webhook points elsewhere. | Check the secret and the URL with your platform operator. |
| Nothing recorded for one event type | The type is not in **Recorded event types**. It is counted in `linear_dropped_counts`. | List the type. Dropped deliveries are not recorded later. |
| A deleted Linear item is still listed | `remove` does not delete rows. | Filter on your side or delete the row. |
| An old state appears after a new one | Events arrived out of order. | The next event for the item corrects it. |
| `409` `K9O_STATE_CONFLICT` with reason `credential_not_bound` on a Linear call | No Linear connection is bound to the install. | Connect Linear in the Console. Nothing was sent. |
| `429` `K9O_RATE_LIMITED` | The per-minute limit is reached. | Wait a minute, or raise **Linear calls per minute**. |
| `503` `LINEAR_CREDENTIAL_PATH_UNAVAILABLE` from the catch-up | Linear is not connected, or the platform's credential store was unavailable. | `details.retryable` `false`: reconnect Linear in the Console. `true`: the next hourly run tries again. |
| `503` `settings_unavailable` | The install's settings could not be read. | Open the install settings, review and save them. |
| The purge answers `skipped` with `retention_unavailable` | **Event ledger retention** cannot be read or is outside 7 to 365. | Set a whole number from 7 to 365. |

## 6. What it stores and where it sends data

**Stores**, in seven tables of your project: issues, projects and comments (including issue descriptions and comment text), the people of an issue (`linear_issue_people`: role and email), the ledger `linear_events` (ids and types only), and two small counter tables (`linear_rate_counters`, `linear_dropped_counts`: integers, no content). No credential and no Linear user id is stored. `linear_events` rows older than the retention setting (90 days by default) are purged daily; the other tables have no retention period.

**Sends**: to Linear's GraphQL API (`api.linear.app`, which you allow-list if your deployment restricts outbound traffic) only, through the platform's credential egress: the catch-up's read queries and the two operator calls. A created issue carries the team id, title, optional description and priority the operator gave; a comment carries the issue id and the text.

## 7. Limits

| Limit | Value |
|---|---|
| Ingress paths | 1 (`/linear`) |
| Linear calls | at most `outbound_api_rate_limit_per_minute` a minute (default 60) |
| Operator request body | 1 MiB |
| Issue title / description / comment | 1 to 255 / 1 to 65536 / 1 to 65536 characters |
| Retention | `linear_events` rows older than **Event ledger retention** (90 days by default, 7 to 365) are purged daily, at most 5 batches of 1000 rows per run; the entity tables are not purged |
| Catch-up | hourly; at most 20 pages or 1000 changes per run by default |
| Status read | at most 1000 ledger rows counted |
| Replay window | none; duplicates collapse on the body hash |

## 8. Placeholders

| Placeholder | Meaning | Where to find it |
|---|---|---|
| `<webhook-url>` | The gateway's address for the `/linear` ingress path. | Given by the platform for your project. |
| `<gateway-url>` | The project's gateway address. | Given by the platform for your project. |
| `<org-slug>`, `<project-slug>` | The slugs of your organization and project. | Given by the platform for your project. |
| `K9O_API_KEY` | An API key of your project, read from the environment variable of that name. | Given by the platform for your project. |
| `<linear-organization-id>` | Your Linear organization id, the `organizationId` of each webhook body and the `installationId` of the status read. | Linear, in a webhook delivery's body. |
| `<team-id>` | The Linear id of the team an issue is created in (a lower-case UUID). | Linear. |
| `<issue-id>` | The id of an issue to comment on (a lower-case UUID). | The `id` the create call returned. |
| `<operator-token>` | The token of a project operator, sent as `Authorization: Bearer <operator-token>`. | Given by the platform for your project. |

## 9. Where to go next

- [Usage guide](usage-guide.md): record events, read the tables, create an issue, change a setting, reconnect Linear, remove the data.
- [API reference](api-reference.md): every route, schedule, table, setting and error.
- [Snippets](snippets/): the code files the pages quote.
