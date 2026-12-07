# Illustrative: shows the shape of the call. Replace the placeholders for your project.

# Read the newest recorded issues from the table the extension fills.
curl -X POST "<gateway-url>/@<project-slug>/query" \
  -H "Authorization: Bearer <operator-token>" \
  -H "Content-Type: application/json" \
  -d '{
  "sql": "SELECT identifier, title, state_name, priority FROM linear_issues ORDER BY updated_at_linear DESC LIMIT 10",
  "params": []
}'
