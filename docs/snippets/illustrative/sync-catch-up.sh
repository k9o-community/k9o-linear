# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Outage catch-up run (scheduler only).
curl -X POST "<gateway-url>/@<project-slug>/extensions/linear/api/schedules/catch-up" \
  -H "Authorization: Bearer <operator-token>"
