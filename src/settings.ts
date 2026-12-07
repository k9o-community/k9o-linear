/**
 * k9o-linear: the install's own settings and how a read of them is judged. A request body never supplies one of them.
 *
 * The declaration is `install_config` in manifest.ts. The read itself (`GET /@<project>/extensions/<slug>/config`,
 * function/config-reader.ts) gives the stored `values`:
 *   - the outbound routes and the ingest judge the two settings they read strictly (`parseSettings`): any non-200 answer,
 *     malformed or missing value, timeout or `needsReview` is `undefined`, and the caller refuses. No fallback to a default.
 *   - the outage catch-up and the ledger purge only read what is already declared as their own bounds (`resolveCatchUpSettings`,
 *     `retentionRawFrom`): the catch-up takes the declared default for a missing or out-of-bounds key. The purge does not: an unreadable read or an out-of-range
 *     `retention_days` skips the purge (nothing deleted); the default applies only to an unset key on a successful read.
 */
/** What `retentionRawFrom` yields when the settings read failed; the ledger purge skips on it. An unset key is `undefined`. */
export const RETENTION_UNREADABLE: unique symbol = Symbol("retention_read_failed");
export const KEY_CATCH_UP_ENABLED = "catch_up_enabled";
export const KEY_FIRST_RUN_LOOKBACK_HOURS = "catch_up_first_run_lookback_hours";
export const KEY_OVERLAP_MINUTES = "catch_up_overlap_minutes";
export const KEY_MAX_PAGES = "catch_up_max_pages_per_run";
export const KEY_MAX_ENTITIES = "catch_up_max_entities_per_run";
export const KEY_RETENTION_DAYS = "retention_days";
export const KEY_RATE_LIMIT = "outbound_api_rate_limit_per_minute";
export const KEY_EVENT_TYPES = "enabled_event_types";

/** The event types the `enabled_event_types` setting may list: the types src/webhook.ts knows. */
export const EVENT_TYPES = ["Issue", "IssueLabel", "Comment", "Project", "ProjectUpdate", "Cycle", "User", "Team"] as const;
export type EventTypeName = (typeof EVENT_TYPES)[number];

/** The declared defaults. Shown to the operator by the Console; never used when a read fails. */
export const DEFAULT_ENABLED_EVENT_TYPES: readonly EventTypeName[] = ["Issue", "Project", "Comment"];
export const DEFAULT_RATE_LIMIT_PER_MINUTE = 60;
/** The bounds of `outbound_api_rate_limit_per_minute`; -1 means no ceiling. */
export const RATE_LIMIT_MIN = 1;
export const RATE_LIMIT_MAX = 100_000;

const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;

export type InstallSettings = {
  readonly enabledEventTypes: readonly string[];
  /** -1 = no ceiling. */
  readonly outboundApiRateLimitPerMinute: number;
};

export interface SettingsReader {
  read(): Promise<InstallSettings | undefined>;
}

/** The two settings the outbound routes and the ingest read, or `undefined` when either is missing or out of its declared bounds. */
export function parseSettings(v: Record<string, unknown>): InstallSettings | undefined {
  const types = v[KEY_EVENT_TYPES];
  const rate = v[KEY_RATE_LIMIT];
  if (!Array.isArray(types) || types.length > EVENT_TYPES.length || !types.every((t) => typeof t === "string" && (EVENT_TYPES as readonly string[]).includes(t))) return undefined;
  if (typeof rate !== "number" || !Number.isInteger(rate) || !(rate === -1 || (rate >= RATE_LIMIT_MIN && rate <= RATE_LIMIT_MAX))) return undefined;
  return { enabledEventTypes: [...(types as string[])], outboundApiRateLimitPerMinute: rate };
}

export type CatchUpSettings = { enabled: boolean; firstRunLookbackMs: number; overlapMs: number; maxPages: number; maxEntities: number };

const intIn = (v: unknown, min: number, max: number, dflt: number): number =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : dflt;

/** `raw` is the install's key map, or anything else (undefined when the read failed): every bad or missing key takes its default. */
export function resolveCatchUpSettings(raw: unknown): CatchUpSettings {
  const o = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return {
    enabled: typeof o[KEY_CATCH_UP_ENABLED] === "boolean" ? (o[KEY_CATCH_UP_ENABLED] as boolean) : true,
    firstRunLookbackMs: intIn(o[KEY_FIRST_RUN_LOOKBACK_HOURS], 1, 168, 24) * HOUR_MS,
    overlapMs: intIn(o[KEY_OVERLAP_MINUTES], 5, 240, 60) * MINUTE_MS,
    maxPages: intIn(o[KEY_MAX_PAGES], 1, 20, 20),
    maxEntities: intIn(o[KEY_MAX_ENTITIES], 50, 1000, 1000),
  };
}

/**
 * The retention value out of the key map, for `runLedgerPurge`'s `retentionRaw` (which validates it). A failed read (the
 * map is not an object) yields RETENTION_UNREADABLE so the purge skips; a successful read without the key yields
 * undefined, the declared default.
 */
export function retentionRawFrom(raw: unknown): unknown {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>)[KEY_RETENTION_DAYS] : RETENTION_UNREADABLE;
}
