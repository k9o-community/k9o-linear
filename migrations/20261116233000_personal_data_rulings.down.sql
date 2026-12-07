ALTER TABLE linear_comments DROP COLUMN author_email;
ALTER TABLE linear_comments ADD COLUMN user_id TEXT NOT NULL DEFAULT '';
ALTER TABLE linear_projects DROP COLUMN lead_email;
ALTER TABLE linear_projects ADD COLUMN lead_id TEXT;
ALTER TABLE linear_issues ADD COLUMN creator_id TEXT NOT NULL DEFAULT '';
ALTER TABLE linear_issues ADD COLUMN assignee_id TEXT;
CREATE INDEX linear_issues_by_assignee
  ON linear_issues (organization_id, assignee_id)
  WHERE assignee_id IS NOT NULL;
DROP TABLE linear_issue_people;
CREATE TABLE linear_sync_state (
  organization_id      TEXT PRIMARY KEY,
  installed_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_delivery_id     TEXT,
  last_event_received  TIMESTAMPTZ
);
