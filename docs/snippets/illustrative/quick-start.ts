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
