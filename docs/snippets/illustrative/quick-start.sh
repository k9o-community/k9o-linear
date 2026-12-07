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
