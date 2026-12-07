-- k9o-linear — initial schema (6 tables).
--
-- All tables live in the per-project extension schema k9o_<proj_id>_ext_linear
-- (declared by the platform applicator from manifest.schema.tables; this
-- migration creates them without the schema prefix — the applicator wraps
-- the migration with SET search_path).
--
-- Raw event ledger (keyed by Linear-Delivery UUID) + 3 materialised entity
-- tables (issues / projects / comments) + team registry + sync state.

CREATE TABLE linear_events (
  delivery_id       TEXT PRIMARY KEY,              -- Linear-Delivery UUID; idempotency key
  event_type        TEXT NOT NULL,                 -- "Issue" | "Comment" | "Project" | etc.
  action            TEXT NOT NULL,                 -- "create" | "update" | "remove"
  organization_id   TEXT NOT NULL,
  payload           JSONB NOT NULL,                -- verbatim webhook body
  received_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX linear_events_by_org_received
  ON linear_events (organization_id, received_at DESC);
CREATE INDEX linear_events_by_type_action
  ON linear_events (event_type, action, received_at DESC);

CREATE TABLE linear_issues (
  organization_id    TEXT NOT NULL,
  issue_id           TEXT NOT NULL,               -- Linear UUID (e.g. "abc123")
  identifier         TEXT NOT NULL,               -- Human-readable "ENG-42"
  title              TEXT NOT NULL,
  description        TEXT NOT NULL DEFAULT '',
  state_name         TEXT NOT NULL,               -- "Todo" | "In Progress" | "Done" | etc.
  priority           INT NOT NULL DEFAULT 0,      -- 0=No Priority 1=Urgent 2=High 3=Medium 4=Low
  estimate           NUMERIC,                     -- story points; null if unset
  team_id            TEXT NOT NULL,
  project_id         TEXT,                        -- null if no project assigned
  assignee_id        TEXT,                        -- null if unassigned
  creator_id         TEXT NOT NULL DEFAULT '',
  label_ids          JSONB NOT NULL DEFAULT '[]'::jsonb,
  due_date           TEXT,                        -- ISO date "YYYY-MM-DD" or null
  created_at_linear  TIMESTAMPTZ,
  updated_at_linear  TIMESTAMPTZ,
  last_event_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, issue_id)
);

CREATE INDEX linear_issues_by_team
  ON linear_issues (organization_id, team_id, state_name);
CREATE INDEX linear_issues_by_project
  ON linear_issues (organization_id, project_id)
  WHERE project_id IS NOT NULL;
CREATE INDEX linear_issues_by_assignee
  ON linear_issues (organization_id, assignee_id)
  WHERE assignee_id IS NOT NULL;
CREATE INDEX linear_issues_by_identifier
  ON linear_issues (organization_id, identifier);

CREATE TABLE linear_projects (
  organization_id    TEXT NOT NULL,
  project_id         TEXT NOT NULL,               -- Linear UUID
  name               TEXT NOT NULL,
  description        TEXT NOT NULL DEFAULT '',
  state              TEXT NOT NULL,               -- "planned" | "started" | "paused" | "completed" | "cancelled"
  progress           NUMERIC NOT NULL DEFAULT 0,  -- 0.0–1.0 completion fraction
  team_ids           JSONB NOT NULL DEFAULT '[]'::jsonb,
  lead_id            TEXT,
  created_at_linear  TIMESTAMPTZ,
  updated_at_linear  TIMESTAMPTZ,
  last_event_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, project_id)
);

CREATE INDEX linear_projects_by_state
  ON linear_projects (organization_id, state);

CREATE TABLE linear_comments (
  organization_id    TEXT NOT NULL,
  comment_id         TEXT NOT NULL,               -- Linear UUID
  issue_id           TEXT NOT NULL,
  body               TEXT NOT NULL,
  user_id            TEXT NOT NULL DEFAULT '',
  edited             BOOLEAN NOT NULL DEFAULT false,
  created_at_linear  TIMESTAMPTZ,
  updated_at_linear  TIMESTAMPTZ,
  last_event_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, comment_id)
);

CREATE INDEX linear_comments_by_issue
  ON linear_comments (organization_id, issue_id, created_at_linear DESC);

CREATE TABLE linear_teams (
  organization_id    TEXT NOT NULL,
  team_id            TEXT NOT NULL,               -- Linear UUID
  name               TEXT NOT NULL,
  key                TEXT NOT NULL,               -- Short key e.g. "ENG"
  description        TEXT NOT NULL DEFAULT '',
  timezone           TEXT NOT NULL DEFAULT 'Etc/UTC',
  last_event_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, team_id)
);

CREATE TABLE linear_sync_state (
  organization_id      TEXT PRIMARY KEY,
  access_token_ct      TEXT NOT NULL,             -- Kibo-encrypted access token ciphertext
  access_token_key_id  TEXT NOT NULL,             -- Kibo key ID for decryption
  installed_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_delivery_id     TEXT,                      -- deliveryId of last-processed webhook
  last_event_received  TIMESTAMPTZ
);
