-- k9o-linear: two small counter tables, no personal data.
--   linear_rate_counters: calls made in one minute of the install (outbound_api_rate_limit_per_minute); minute_bucket is whole minutes since the epoch.
--   linear_dropped_counts: deliveries acknowledged and dropped because their event type is not in enabled_event_types, one row per event type.
CREATE TABLE linear_rate_counters (
  minute_bucket BIGINT PRIMARY KEY,
  count         INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE linear_dropped_counts (
  event_type TEXT PRIMARY KEY,
  count      INTEGER NOT NULL DEFAULT 0
);
