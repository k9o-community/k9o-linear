-- k9o-linear: drop the table nothing writes (and the status route that read it), stop storing Linear user ids,
-- and keep the people of an issue, comment and project as emails.
DROP TABLE linear_sync_state;
CREATE TABLE linear_issue_people (
  organization_id  TEXT NOT NULL,
  issue_id         TEXT NOT NULL,
  role             TEXT NOT NULL,
  email            TEXT,
  PRIMARY KEY (organization_id, issue_id, role)
);
DROP INDEX linear_issues_by_assignee;
ALTER TABLE linear_issues DROP COLUMN assignee_id;
ALTER TABLE linear_issues DROP COLUMN creator_id;
ALTER TABLE linear_projects DROP COLUMN lead_id;
ALTER TABLE linear_projects ADD COLUMN lead_email TEXT;
ALTER TABLE linear_comments DROP COLUMN user_id;
ALTER TABLE linear_comments ADD COLUMN author_email TEXT;
