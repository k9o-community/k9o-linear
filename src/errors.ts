/**
 * k9o-linear — extension-emitted error codes.
 *
 * All codes use the `LINEAR_*` prefix (the extension's error-code
 * namespace). These are extension-typed-binding
 * namespace codes. Gateway-substrate errors (K9O_*)
 * are emitted by the platform, not this extension.
 *
 * Error contract.
 */

export const LinearErrorCode = {
  /** Linear API rate-limit reached; `X-RateLimit-Reset` retry-after applies. */
  API_RATE_LIMITED: "LINEAR_API_RATE_LIMITED",
  /** OAuth refresh failed; reactive-detection on background tick. */
  TOKEN_REFRESH_FAILED: "LINEAR_TOKEN_REFRESH_FAILED",
  /** GraphQL syntax / semantic error returned by Linear. */
  GRAPHQL_QUERY_INVALID: "LINEAR_GRAPHQL_QUERY_INVALID",
  /** Outbound call targeting an issue that does not exist or was archived. */
  ISSUE_NOT_FOUND: "LINEAR_ISSUE_NOT_FOUND",
  /** The catch-up has no usable Linear credential (none sent, or the platform refused the send because Linear is not connected for the install); it refuses and records no run. */
  CREDENTIAL_PATH_UNAVAILABLE: "LINEAR_CREDENTIAL_PATH_UNAVAILABLE",
  /** The daily ledger purge stopped on an error or a missing delete call; nothing further was deleted. */
  LEDGER_PURGE_FAILED: "LINEAR_LEDGER_PURGE_FAILED",
} as const satisfies Record<string, `LINEAR_${string}`>;

export type LinearErrorCode = (typeof LinearErrorCode)[keyof typeof LinearErrorCode];

/** HTTP status codes paired with each LinearErrorCode. */
export const LinearErrorHttpStatus: Record<LinearErrorCode, number> = {
  LINEAR_API_RATE_LIMITED: 503,
  LINEAR_TOKEN_REFRESH_FAILED: 503,
  LINEAR_GRAPHQL_QUERY_INVALID: 400,
  LINEAR_ISSUE_NOT_FOUND: 404,
  LINEAR_CREDENTIAL_PATH_UNAVAILABLE: 503,
  LINEAR_LEDGER_PURGE_FAILED: 502,
} as const;
