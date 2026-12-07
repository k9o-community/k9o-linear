# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Daily ledger purge (scheduler only).
curl -X POST "<gateway-url>/@<project-slug>/extensions/linear/api/schedules/ledger-purge" \
  -H "Authorization: Bearer <operator-token>"
