// Illustrative: shows the shape of the call. Replace the placeholders for your project.
// Outage catch-up run (scheduler only).

import { createClient } from "@k9o/core";

const k9o = createClient({
  apiKey: process.env.K9O_API_KEY,
  orgSlug: "<org-slug>",
  projectSlug: "<project-slug>",
});

const linear = k9o.extensions.get("linear");

try {
  const result = await linear.sync.catchUp();
  console.log(result);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
}
