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
