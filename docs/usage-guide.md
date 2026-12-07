# Linear usage guide

For integrators and operators. Each task starts from a project and ends in a result you can check. The routes, tables, settings and errors are in the [API reference](api-reference.md); the placeholders are in the [README](README.md#8-placeholders).

## Contents

1. [Connect the webhook](#1-connect-the-webhook)
2. [Read what was recorded](#2-read-what-was-recorded)
3. [Handle redeliveries, deletes and ordering](#3-handle-redeliveries-deletes-and-ordering)
4. [Create an issue or a comment](#4-create-an-issue-or-a-comment)
5. [Change a setting](#5-change-a-setting)
6. [Reconnect Linear or rotate the webhook secret](#6-reconnect-linear-or-rotate-the-webhook-secret)
7. [Follow the data from Linear to your tables](#7-follow-the-data-from-linear-to-your-tables)
8. [Stop recording and remove the data](#8-stop-recording-and-remove-the-data)

## 1. Connect the webhook

**Goal**: have Linear deliver events to your project and see an issue recorded.

**Before you start**: the extension is installed in the project, and you know `<webhook-url>` and the platform's signing secret reference `kibo://webhook-secrets/linear`.

1. In Linear, create a webhook with the URL `<webhook-url>` and subscribe it to Issue, Comment and Project events. Register its signing secret at the platform under `kibo://webhook-secrets/linear`.
2. Create or edit an issue in Linear. The gateway verifies `Linear-Signature` and dispatches the delivery to the extension.

**Check**: `linear_events` has a row whose `delivery_id` is `sha256:<hex of the body>`, and `linear_issues` has a row for the issue.

**When it goes wrong**

- No row appears: the gateway refused the signature, so the extension never saw the delivery. Check the secret and the URL.
- Rows appear for Issue events only: the other types are not in **Recorded event types**.

**Next**: task 2.

## 2. Read what was recorded

**Goal**: query the recorded issues, comments and projects.

**Before you start**: task 1 produced rows.

1. Read the project tables with the platform SDK. The columns of each table are in the [API reference](api-reference.md#3-tables).

`snippets/illustrative/read-recorded.ts`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```ts
import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

type LinearIssue = { identifier: string; title: string; state_name: string; priority: number };

// Read the newest recorded issues from the table the extension fills.
const rows = await k9o.query<LinearIssue>(
  "SELECT identifier, title, state_name, priority FROM linear_issues ORDER BY updated_at_linear DESC LIMIT 10",
);

for (const issue of rows.data) {
  console.log(`${issue.identifier} ${issue.title} (${issue.state_name})`);
}
```

`snippets/illustrative/read-recorded.sh`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```sh
# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Read the newest recorded issues from the table the extension fills.
curl -X POST "<gateway-url>/@<project-slug>/query" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
  "sql": "SELECT identifier, title, state_name, priority FROM linear_issues ORDER BY updated_at_linear DESC LIMIT 10",
  "params": []
}'
```

2. Join on `organization_id` and the Linear id. An issue's assignee and creator are rows of `linear_issue_people` (`organization_id`, `issue_id`, `role`, `email`); `email` is null when Linear returned none. A comment's author is `author_email` and a project's lead `lead_email`. A comment's `issue_id` is the id of its issue; `linear_issues.identifier` is the readable key such as `ENG-42`.

**Check**: `linear_issues.state_name`, `priority` (0 none, 1 urgent, 2 high, 3 medium, 4 low), `label_ids` and `updated_at_linear` match the issue in Linear as of the last event the extension received for it.

**When it goes wrong**

- A field is empty because the event body did not carry it: a missing `state` gives an empty `state_name`; a missing `team` gives an empty `team_id`.

**Next**: task 3.

## 3. Handle redeliveries, deletes and ordering

**Goal**: know what a repeated, a deleted or an out-of-order event does.

**Before you start**: task 1 is done.

1. Redelivery: the key is the SHA-256 of the signed body. Linear's retries resend the same bytes and collapse to one event; an edited resend is a new event. The `Linear-Delivery` header is unsigned and not used.
2. Age: the body `createdAt` is not checked, so a late retry is applied.
3. Delete: a `remove` event upserts the row from the event data. The row stays; a query for live items has to account for that.
4. Order: entity upserts are last-write-wins. If an older event arrives after a newer one, the row shows the older state until the next event for that item.
5. A failed delivery: the ledger row is written last. A retry after a partial failure re-applies the entity upserts and writes the ledger row; a retry after success is a duplicate and changes nothing.

**Check**: `linear_events` holds one row per distinct signed body.

**When it goes wrong**

- A deleted item still shows in a query: filter on your side or delete the row.
- An old state shows: wait for the next event for the item.

**Next**: task 4.

## 4. Create an issue or a comment

**Goal**: create an issue in Linear from the project.

**Before you start**: Linear is connected to the install in the Console (role `linear-api`, permissions `read`, `issues:create`, `comments:create`), and you act as a project administrator (role `PROJECT_ADMIN`).

Each operation is called as `k9o.extensions.get("linear").<group>.<verb>(input)`. The group and verb are the operation's `x-k9o-method` in `openapi.yaml` (`issues.create`, `issues.comment`, `sync.status`). The input is one object holding each path parameter under its camelCase name as a string (`issue_id` is `issueId`), the query parameters under `query` and the body fields under `body`, and no other key; the result holds the fields of its success answer. A handle method sends one request to the extension's declared route, with the caller's credential, and the gateway admits operator sessions only.

| Route | Call |
|---|---|
| `POST /issues` | `linear.issues.create` |
| `POST /issues/:issue_id/comments` | `linear.issues.comment` |
| `GET /sync/status` | `linear.sync.status` |

1. Call `issues.create` with `team_id` and `title`. Add `description` or `priority` if you want. To comment, call `issues.comment` with `issueId` and `body`.

`snippets/illustrative/create-issue.ts`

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
  // Create an issue, then comment on it.
  const issue = await linear.issues.create({
    body: {
      team_id: "<team-id>",
      title: "Example issue",
      description: "Created through the extension.",
      priority: 3,
    },
  });

  const comment = await linear.issues.comment({
    issueId: issue.id,
    body: {
      body: "Created and commented through the extension.",
    },
  });
  console.log(`Commented on ${issue.identifier}: ${comment.url}`);
} catch (error) {
  // A refused call, for example credential_not_bound, INVALID_REQUEST_BODY or a rate limit, rejects.
  console.log(`Linear call refused: ${error instanceof Error ? error.message : error}`);
}
```

`snippets/illustrative/create-issue.sh`

Illustrative: shows the shape of the call. Replace the placeholders for your project.

```sh
# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Create an issue, then comment on it.
curl -X POST "<gateway-url>/@<project-slug>/extensions/linear/api/issues" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
  "team_id": "<team-id>",
  "title": "Example issue",
  "description": "Created through the extension.",
  "priority": 3
}'

curl -X POST "<gateway-url>/@<project-slug>/extensions/linear/api/issues/<issue-id>/comments" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
  "body": "Created and commented through the extension."
}'
```

**Check**: `issues.create` resolves with `id`, `identifier` and `url`. Linear shows the issue, and the delivery Linear then sends is recorded as in task 1.

**When it goes wrong**

- `409` `K9O_STATE_CONFLICT` with reason `credential_not_bound`: connect Linear in the Console.
- `429` `K9O_RATE_LIMITED`: the per-minute limit is reached; nothing was sent.
- `400` `INVALID_REQUEST_BODY`: `team_id` is not a lower-case UUID, or a field is out of range.

**Next**: task 5.

## 5. Change a setting

**Goal**: change which types are recorded, the call limit, the retention or the catch-up.

**Before you start**: you are a project administrator and can complete a fresh step-up.

1. Open the install settings of the extension in the Console.
2. Change the setting. The ranges are in the [README](README.md#4-install-and-configure). Add a type to **Recorded event types** and subscribe the Linear webhook to it.
3. Save. The next call or run reads the new value.

**Check**: a delivery of the new type writes a row; `GET /sync/status` lists it.

**When it goes wrong**

- A value outside its range is refused when you save.
- Deliveries dropped before the change stay unrecorded.

**Next**: task 6.

## 6. Reconnect Linear or rotate the webhook secret

**Goal**: replace the Linear connection or the webhook secret without losing events.

**Before you start**: you are a project administrator and can edit the Linear webhook.

1. To reconnect Linear, connect it again in the Console and grant `read`, `issues:create` and `comments:create`. The platform adds the new credential to the next call; the extension never sees it.
2. To rotate the webhook secret, register the new secret under `kibo://webhook-secrets/linear`, then set the same value on the Linear webhook.

**Check**: `POST /issues` answers `201`, and the next hourly catch-up does not answer `503` `LINEAR_CREDENTIAL_PATH_UNAVAILABLE`. A new Linear event is recorded.

**When it goes wrong**

- Between the two secret changes, Linear's deliveries are refused by the gateway. The catch-up reads what changed during the gap when it is on.
- `LINEAR_CREDENTIAL_PATH_UNAVAILABLE` with `details.retryable` `false`: connect Linear again.

**Next**: task 7.

## 7. Follow the data from Linear to your tables

**Goal**: know what arrives, where it is stored and what leaves.

1. Linear posts a delivery to `<webhook-url>`. The gateway verifies the signature and passes the body to the extension.
2. The extension writes the entity row (`linear_issues`, `linear_projects`, `linear_comments`, and `linear_issue_people` for an issue) and, last, one ledger row in `linear_events` keyed by the hash of the body. A repeat of the same bytes changes nothing.
3. A delivery of an unlisted type changes only the count in `linear_dropped_counts`.
4. Every hour the catch-up reads what changed in Linear and writes it through the same path, so an outage leaves no gap.
5. Outbound, only the catch-up's queries and the operator calls of task 4 send a request, to Linear, through the platform's credential egress.
6. Every day the purge deletes `linear_events` rows older than the retention setting.

**Check**: read `linear_events`, then the entity table. `GET /sync/status` counts the ledger per type.

**When it goes wrong**: see task 1.

**Next**: task 8.

## 8. Stop recording and remove the data

**Goal**: stop recording and clear what was stored.

1. Delete or disable the webhook in Linear. Deliveries stop.
2. Set **Catch up after an outage** to false, so the hourly run reads nothing.
3. Remove rows from the seven tables through the platform's table tools. The only deletion the extension makes is the daily purge of old `linear_events` rows.

**Check**: new Linear events add no rows.

**When it goes wrong**: if rows keep appearing, the webhook or the catch-up is still on.

## More operations

| Operation | Route | Platform SDK | curl |
|---|---|---|---|
| `sync.catchUp` | `POST /schedules/catch-up` | [SDK](snippets/illustrative/sync-catch-up.ts) | [curl](snippets/illustrative/sync-catch-up.sh) |
| `sync.purge` | `POST /schedules/ledger-purge` | [SDK](snippets/illustrative/sync-purge.ts) | [curl](snippets/illustrative/sync-purge.sh) |
