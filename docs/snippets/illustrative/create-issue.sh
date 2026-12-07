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
