-- k9o-linear: recreate linear_teams exactly as 20260516000001_init defined it.
CREATE TABLE IF NOT EXISTS linear_teams (
  organization_id    TEXT NOT NULL,
  team_id            TEXT NOT NULL,               -- Linear UUID
  name               TEXT NOT NULL,
  key                TEXT NOT NULL,               -- Short key e.g. "ENG"
  description        TEXT NOT NULL DEFAULT '',
  timezone           TEXT NOT NULL DEFAULT 'Etc/UTC',
  last_event_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, team_id)
);
