/**
 * The webhook normaliser, the entity extractors and the GraphQL response parser (src/webhook.ts).
 */
import { describe, expect, test } from "bun:test";
import { extractCommentRow, extractCycleRow, extractIssueRow, extractProjectRow, normaliseWebhook, parseGraphQLResponse } from "../src/webhook.ts";

const TEST_DELIVERY_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const TEST_ORG_ID = "org_test_linear_12345";
const NOW_MS = 1747440000000;
const CREATED_AT_FRESH = new Date(NOW_MS - 60_000).toISOString();

describe("normaliseWebhook", () => {
  const baseBody = {
    type: "Issue",
    action: "create",
    organizationId: TEST_ORG_ID,
    createdAt: CREATED_AT_FRESH,
    data: { id: "issue_abc", title: "Fix the bug" },
  };

  test("extracts eventType, action, deliveryId, organizationId", () => {
    const event = normaliseWebhook(TEST_DELIVERY_ID, baseBody);
    expect(event.eventType).toBe("Issue");
    expect(event.action).toBe("create");
    expect(event.deliveryId).toBe(TEST_DELIVERY_ID);
    expect(event.organizationId).toBe(TEST_ORG_ID);
  });

  test("unknown type maps to 'unknown'", () => {
    const event = normaliseWebhook(TEST_DELIVERY_ID, { ...baseBody, type: "InventedType" });
    expect(event.eventType).toBe("unknown");
  });

  test("unknown action maps to 'unknown'", () => {
    const event = normaliseWebhook(TEST_DELIVERY_ID, { ...baseBody, action: "archive" });
    expect(event.action).toBe("unknown");
  });

  test("never falls back to webhookId (names the subscription, not a delivery)", () => {
    const body = { ...baseBody, webhookId: "fallback-uuid-999" };
    const event = normaliseWebhook(undefined, body);
    expect(event.deliveryId).toBe("");
  });

  test("updatedFrom is extracted when present", () => {
    const body = { ...baseBody, action: "update", updatedFrom: { title: "Old title" } };
    const event = normaliseWebhook(TEST_DELIVERY_ID, body);
    expect(event.updatedFrom).toEqual({ title: "Old title" });
  });

  test("updatedFrom is null when absent", () => {
    const event = normaliseWebhook(TEST_DELIVERY_ID, baseBody);
    expect(event.updatedFrom).toBeNull();
  });

  test("Comment event type is recognised", () => {
    const event = normaliseWebhook(TEST_DELIVERY_ID, { ...baseBody, type: "Comment" });
    expect(event.eventType).toBe("Comment");
  });

  test("Project event type is recognised", () => {
    const event = normaliseWebhook(TEST_DELIVERY_ID, { ...baseBody, type: "Project" });
    expect(event.eventType).toBe("Project");
  });
});

// ---------------------------------------------------------------------------
// Entity extractors
// ---------------------------------------------------------------------------

describe("extractIssueRow", () => {
  const issueBody = {
    type: "Issue",
    action: "create",
    organizationId: TEST_ORG_ID,
    createdAt: CREATED_AT_FRESH,
    data: {
      id: "issue_abc123",
      identifier: "ENG-42",
      title: "Implement OAuth flow",
      description: "Detailed description here",
      state: { name: "In Progress" },
      priority: 2,
      estimate: 5,
      team: { id: "team_eng" },
      project: { id: "proj_q3" },
      assignee: { id: "user_alice", email: " Alice@Example.com" },
      creator: { id: "user_bob" },
      labels: { nodes: [{ id: "label_bug" }, { id: "label_backend" }] },
      dueDate: "2026-06-01",
      createdAt: "2026-05-10T08:00:00.000Z",
      updatedAt: "2026-05-16T14:00:00.000Z",
    },
  };

  test("extracts all issue fields", () => {
    const event = normaliseWebhook(TEST_DELIVERY_ID, issueBody);
    const row = extractIssueRow(event);
    expect(row).not.toBeNull();
    expect(row?.issueId).toBe("issue_abc123");
    expect(row?.identifier).toBe("ENG-42");
    expect(row?.title).toBe("Implement OAuth flow");
    expect(row?.stateName).toBe("In Progress");
    expect(row?.priority).toBe(2);
    expect(row?.estimate).toBe(5);
    expect(row?.teamId).toBe("team_eng");
    expect(row?.projectId).toBe("proj_q3");
    expect(row?.assigneeEmail).toBe("alice@example.com");
    expect(row?.creatorEmail).toBeNull();
    expect(Object.keys(row ?? {})).not.toContain("assigneeId");
    expect(row?.labelIds).toEqual(["label_bug", "label_backend"]);
    expect(row?.dueDate).toBe("2026-06-01");
    expect(row?.organizationId).toBe(TEST_ORG_ID);
  });

  test("returns null for non-Issue events", () => {
    const event = normaliseWebhook(TEST_DELIVERY_ID, { ...issueBody, type: "Comment" });
    expect(extractIssueRow(event)).toBeNull();
  });

  test("assigneeEmail is null when no assignee", () => {
    const body = { ...issueBody, data: { ...issueBody.data, assignee: undefined } };
    const event = normaliseWebhook(TEST_DELIVERY_ID, body);
    expect(extractIssueRow(event)?.assigneeEmail).toBeNull();
  });

  test("projectId is null when no project", () => {
    const body = { ...issueBody, data: { ...issueBody.data, project: undefined } };
    const event = normaliseWebhook(TEST_DELIVERY_ID, body);
    expect(extractIssueRow(event)?.projectId).toBeNull();
  });

  test("estimate is null when not set", () => {
    const body = { ...issueBody, data: { ...issueBody.data, estimate: undefined } };
    const event = normaliseWebhook(TEST_DELIVERY_ID, body);
    expect(extractIssueRow(event)?.estimate).toBeNull();
  });
});

describe("extractProjectRow", () => {
  const projectBody = {
    type: "Project",
    action: "update",
    organizationId: TEST_ORG_ID,
    createdAt: CREATED_AT_FRESH,
    data: {
      id: "proj_q3_roadmap",
      name: "Q3 Roadmap",
      description: "Key initiatives for Q3",
      state: "started",
      progress: 0.35,
      teams: { nodes: [{ id: "team_eng" }, { id: "team_design" }] },
      lead: { id: "user_alice", email: "Lead@Example.com" },
      createdAt: "2026-04-01T09:00:00.000Z",
      updatedAt: "2026-05-15T11:00:00.000Z",
    },
  };

  test("extracts all project fields", () => {
    const event = normaliseWebhook(TEST_DELIVERY_ID, projectBody);
    const row = extractProjectRow(event);
    expect(row?.projectId).toBe("proj_q3_roadmap");
    expect(row?.name).toBe("Q3 Roadmap");
    expect(row?.state).toBe("started");
    expect(row?.progress).toBe(0.35);
    expect(row?.teamIds).toEqual(["team_eng", "team_design"]);
    expect(row?.leadEmail).toBe("lead@example.com");
    expect(row?.organizationId).toBe(TEST_ORG_ID);
  });

  test("returns null for non-Project events", () => {
    const event = normaliseWebhook(TEST_DELIVERY_ID, { ...projectBody, type: "Issue" });
    expect(extractProjectRow(event)).toBeNull();
  });

  test("leadEmail is null when no lead", () => {
    const body = { ...projectBody, data: { ...projectBody.data, lead: undefined } };
    const event = normaliseWebhook(TEST_DELIVERY_ID, body);
    expect(extractProjectRow(event)?.leadEmail).toBeNull();
  });
});

describe("extractCommentRow", () => {
  const commentBody = {
    type: "Comment",
    action: "create",
    organizationId: TEST_ORG_ID,
    createdAt: CREATED_AT_FRESH,
    data: {
      id: "comment_xyz",
      body: "Looks good to me!",
      issue: { id: "issue_abc123" },
      user: { id: "user_alice", email: "A@B.co" },
      edited: false,
      createdAt: "2026-05-16T10:00:00.000Z",
      updatedAt: "2026-05-16T10:00:00.000Z",
    },
  };

  test("extracts all comment fields", () => {
    const event = normaliseWebhook(TEST_DELIVERY_ID, commentBody);
    const row = extractCommentRow(event);
    expect(row?.commentId).toBe("comment_xyz");
    expect(row?.body).toBe("Looks good to me!");
    expect(row?.issueId).toBe("issue_abc123");
    expect(row?.userEmail).toBe("a@b.co");
    expect(row?.edited).toBe(false);
    expect(row?.organizationId).toBe(TEST_ORG_ID);
  });

  test("returns null for non-Comment events", () => {
    const event = normaliseWebhook(TEST_DELIVERY_ID, { ...commentBody, type: "Issue" });
    expect(extractCommentRow(event)).toBeNull();
  });
});


describe("parseGraphQLResponse", () => {
  test("returns data on success", () => {
    const result = parseGraphQLResponse({ data: { viewer: { id: "u1" } } });
    expect((result as Record<string, unknown>)["viewer"]).toEqual({ id: "u1" });
  });

  test("throws on errors array (uses first error message + code)", () => {
    expect(() =>
      parseGraphQLResponse({
        data: null,
        errors: [{ message: "Not found", extensions: { code: "NOT_FOUND" } }],
      }),
    ).toThrow("Linear GraphQL error [NOT_FOUND]: Not found");
  });

  test("throws when errors array is present even with partial data", () => {
    expect(() =>
      parseGraphQLResponse({ data: { partial: true }, errors: [{ message: "Partial error" }] }),
    ).toThrow("Partial error");
  });

  test("throws when data is null with no errors", () => {
    expect(() => parseGraphQLResponse({ data: null })).toThrow("response missing data");
  });

  test("uses UNKNOWN code when extensions missing", () => {
    expect(() =>
      parseGraphQLResponse({ data: null, errors: [{ message: "Oops" }] }),
    ).toThrow("[UNKNOWN]: Oops");
  });
});

// ---------------------------------------------------------------------------
// Install flow integration
// ---------------------------------------------------------------------------

describe("extractCycleRow", () => {
  const cycleBody = {
    type: "Cycle",
    action: "create",
    organizationId: TEST_ORG_ID,
    createdAt: CREATED_AT_FRESH,
    data: {
      id: "cycle_abc",
      number: 7,
      name: "Sprint 7",
      startsAt: "2026-06-01T00:00:00.000Z",
      endsAt: "2026-06-14T23:59:59.000Z",
      completedAt: null,
      progress: 0.0,
      team: { id: "team_eng" },
    },
  };

  test("extracts all cycle fields", () => {
    const event = normaliseWebhook(TEST_DELIVERY_ID, cycleBody);
    const row = extractCycleRow(event);
    expect(row).not.toBeNull();
    expect(row?.cycleId).toBe("cycle_abc");
    expect(row?.number).toBe(7);
    expect(row?.name).toBe("Sprint 7");
    expect(row?.teamId).toBe("team_eng");
    expect(row?.startsAt).toBe("2026-06-01T00:00:00.000Z");
    expect(row?.endsAt).toBe("2026-06-14T23:59:59.000Z");
    expect(row?.completedAt).toBeNull();
    expect(row?.progress).toBe(0);
    expect(row?.organizationId).toBe(TEST_ORG_ID);
  });

  test("returns null for non-Cycle events", () => {
    const event = normaliseWebhook(TEST_DELIVERY_ID, { ...cycleBody, type: "Issue" });
    expect(extractCycleRow(event)).toBeNull();
  });

  test("name is null when absent from payload", () => {
    const body = { ...cycleBody, data: { ...cycleBody.data, name: null } };
    const event = normaliseWebhook(TEST_DELIVERY_ID, body);
    expect(extractCycleRow(event)?.name).toBeNull();
  });

  test("completedAt is set when cycle is completed", () => {
    const body = {
      ...cycleBody,
      data: { ...cycleBody.data, completedAt: "2026-06-14T18:00:00.000Z" },
    };
    const event = normaliseWebhook(TEST_DELIVERY_ID, body);
    expect(extractCycleRow(event)?.completedAt).toBe("2026-06-14T18:00:00.000Z");
  });

  test("a Cycle event yields a cycle row and no issue, project or comment row", () => {
    const event = normaliseWebhook(TEST_DELIVERY_ID, {
      type: "Cycle",
      action: "create",
      organizationId: TEST_ORG_ID,
      createdAt: CREATED_AT_FRESH,
      data: { id: "cycle_1", number: 1, startsAt: CREATED_AT_FRESH, endsAt: CREATED_AT_FRESH, team: { id: "team_eng" } },
    });
    expect(extractCycleRow(event)?.cycleId).toBe("cycle_1");
    expect(extractIssueRow(event)).toBeNull();
    expect(extractProjectRow(event)).toBeNull();
    expect(extractCommentRow(event)).toBeNull();
  });
});

