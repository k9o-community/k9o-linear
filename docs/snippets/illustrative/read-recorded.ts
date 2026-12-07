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
