/**
 * k9o-linear: the one Linear call behind each outbound route, and the checks every request passes first.
 *
 * The request goes out through the injected egress fetch (`credentials.send` on the `linear-api` role); core adds the
 * credential. Nothing here holds a secret or sets a credential header. The url string is Linear's GraphQL address only as
 * the request url; the role's binding decides where the call really goes.
 *
 * Two fixed GraphQL documents are sent, one per route, with the caller's values only in `variables`. There is no other
 * mutation text in this extension: the sweep in test/no-token-sweep.test.ts pins that.
 *
 * One call per route, no retry. A Linear answer is read into a closed set of fields; no Linear body or error text is
 * passed on. Errors:
 *   - 429, or a GraphQL RATELIMITED code      -> 503 LINEAR_API_RATE_LIMITED
 *   - GraphQL errors on a 200, or a 400       -> 400 LINEAR_GRAPHQL_QUERY_INVALID, fixed text
 *   - a not-found answer (404, or a GraphQL not-found code) -> 404 LINEAR_ISSUE_NOT_FOUND
 *   - any other failure                       -> 502 K9O_UPSTREAM_UNAVAILABLE, with the status only
 *   - the role is not bound (core refuses the send) -> 409 K9O_STATE_CONFLICT, reason credential_not_bound
 */
import type { EgressFetch } from "./credentials.ts";
import { LinearErrorCode, LinearErrorHttpStatus } from "./errors.ts";

export const LINEAR_GRAPHQL_API = "https://api.linear.app/graphql";

/** Linear's issue and team ids are UUIDs. The format is ours: it is not read from Linear's documentation. */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Our caps; each is below any limit Linear is known to apply. */
export const CAPS = {
  title: 255,
  description: 65536,
  comment: 65536,
} as const;

/** The two documents this extension sends. Fixed text: nothing from a request is ever spliced into them. */
export const CREATE_ISSUE_DOCUMENT =
  "mutation CreateIssue($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier url } } }";
export const CREATE_COMMENT_DOCUMENT =
  "mutation CreateComment($input: CommentCreateInput!) { commentCreate(input: $input) { success comment { id url } } }";

/** The answer is read to at most this many bytes. */
export const MAX_ANSWER_BYTES = 1024 * 1024;

export const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export type Fail = { ok: false; code: string; message: string };
export type Parsed<T> = { ok: true; value: T } | Fail;
const bad = (message: string): Fail => ({ ok: false, code: "INVALID_REQUEST_BODY", message });

/** A required text field: a string of 1 to `max` characters (counted as characters, not bytes). */
export function text(b: Record<string, unknown>, key: string, max: number): Parsed<string> {
  const v = b[key];
  if (typeof v !== "string" || v.trim() === "" || [...v].length > max) return bad(`${key} must be a non-empty string of at most ${max} characters`);
  return { ok: true, value: v };
}

/** An optional text field: absent is fine, present must be a non-empty string of at most `max` characters. */
export function optText(b: Record<string, unknown>, key: string, max: number): Parsed<string | undefined> {
  const v = b[key];
  if (v === undefined) return { ok: true, value: undefined };
  if (typeof v !== "string" || v.trim() === "" || [...v].length > max) return bad(`${key} must be a non-empty string of at most ${max} characters`);
  return { ok: true, value: v };
}

/** A required id: a lower-case UUID. Anything else, including a dot segment, is refused. */
export function uuid(raw: unknown, what: string): Parsed<string> {
  if (typeof raw !== "string" || !UUID_RE.test(raw)) return bad(`${what} must be a lower-case UUID`);
  return { ok: true, value: raw };
}

/** An optional whole number from `min` to `max`. */
export function optInt(b: Record<string, unknown>, key: string, min: number, max: number): Parsed<number | undefined> {
  const v = b[key];
  if (v === undefined) return { ok: true, value: undefined };
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) return bad(`${key} must be a whole number from ${min} to ${max}`);
  return { ok: true, value: v };
}

export type RouteError = { status: number; code: string; message: string; context?: Record<string, unknown> };

/** What a call came to: the answer's `data`, or the error to give back. */
export type CallResult = { ok: true; data: Record<string, unknown> } | { ok: false; error: RouteError };

/** Whether a thrown send error is core saying the role has no credential bound to this install. */
export function isNotBound(e: unknown): boolean {
  if (!(e instanceof Error)) return false;
  return (e as { code?: unknown }).code === "K9O_CREDENTIAL_ROLE_UNBOUND";
}

const upstream = (message: string, context?: Record<string, unknown>): CallResult => ({
  ok: false,
  error: { status: 502, code: "K9O_UPSTREAM_UNAVAILABLE", message, ...(context !== undefined ? { context } : {}) },
});

function rateLimited(): CallResult {
  const code = LinearErrorCode.API_RATE_LIMITED;
  return { ok: false, error: { status: LinearErrorHttpStatus[code], code, message: "Linear's rate limit was reached." } };
}

/** The GraphQL error codes and types Linear is read as using for "not found". Used only to choose an error; the text is never passed on. */
const NOT_FOUND_RE = /not[_ -]?found/i;

function classifyGraphQLErrors(errors: unknown[]): CallResult {
  const codes = errors.filter(isObj).flatMap((e) => {
    const ext = isObj(e["extensions"]) ? e["extensions"] : {};
    return [ext["code"], ext["type"]].filter((x): x is string => typeof x === "string");
  });
  if (codes.some((c) => /rate[_ -]?limit/i.test(c))) return rateLimited();
  if (codes.some((c) => NOT_FOUND_RE.test(c)) || errors.filter(isObj).some((e) => typeof e["message"] === "string" && /^entity not found/i.test(e["message"] as string))) {
    const code = LinearErrorCode.ISSUE_NOT_FOUND;
    return { ok: false, error: { status: LinearErrorHttpStatus[code], code, message: "The issue or team was not found, or the connected account cannot see it." } };
  }
  const code = LinearErrorCode.GRAPHQL_QUERY_INVALID;
  return { ok: false, error: { status: LinearErrorHttpStatus[code], code, message: "Linear refused the request." } };
}

/** One POST of `{ query, variables }` to Linear's GraphQL address, and the answer's `data` field by field, or the error to give back. */
export async function callLinear(fetch: EgressFetch, document: string, variables: Record<string, unknown>): Promise<CallResult> {
  let res: Response;
  try {
    res = await fetch(LINEAR_GRAPHQL_API, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ query: document, variables }),
    });
  } catch (e) {
    if (isNotBound(e)) {
      return { ok: false, error: { status: 409, code: "K9O_STATE_CONFLICT", message: "No Linear connection is bound to this install. Nothing was sent.", context: { reason: "credential_not_bound" } } };
    }
    // Never echo what was thrown: it could hold a body.
    return upstream("Linear could not be reached.");
  }

  const status = res.status;
  if (status === 429) return rateLimited();
  if (status === 404) {
    const code = LinearErrorCode.ISSUE_NOT_FOUND;
    return { ok: false, error: { status: LinearErrorHttpStatus[code], code, message: "The issue or team was not found, or the connected account cannot see it." } };
  }
  // A 400 from Linear carries GraphQL errors; read it to tell a rate limit or a not-found from an invalid request.
  let parsed: unknown;
  try {
    const raw = new Uint8Array(await res.arrayBuffer());
    if (raw.byteLength > MAX_ANSWER_BYTES) return status >= 200 && status <= 299 ? upstream("Linear's answer could not be read.", { status }) : upstream("Linear answered with an error.", { status });
    parsed = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    parsed = undefined;
  }
  if (status === 400) {
    if (isObj(parsed) && Array.isArray(parsed["errors"]) && parsed["errors"].length > 0) return classifyGraphQLErrors(parsed["errors"]);
    const code = LinearErrorCode.GRAPHQL_QUERY_INVALID;
    return { ok: false, error: { status: LinearErrorHttpStatus[code], code, message: "Linear refused the request." } };
  }
  if (status < 200 || status > 299) return upstream("Linear answered with an error.", { status });
  if (!isObj(parsed)) return upstream("Linear's answer could not be read.", { status });
  if (Array.isArray(parsed["errors"]) && parsed["errors"].length > 0) return classifyGraphQLErrors(parsed["errors"]);
  const data = parsed["data"];
  if (!isObj(data)) return upstream("Linear's answer could not be read.", { status });
  return { ok: true, data };
}

// ---- the allowlists: what each answer carries back -------------------------------------------------------------------------

/** A Linear id: lower-case hex and hyphens. */
const idOf = (v: unknown): string | undefined => (typeof v === "string" && UUID_RE.test(v) ? v : undefined);
/** An issue identifier such as ENG-42. The pattern is ours. */
const identifierOf = (v: unknown): string | undefined => (typeof v === "string" && /^[A-Z0-9]{1,10}-[0-9]{1,9}$/.test(v) ? v : undefined);
/** A Linear page address: https on linear.app only; anything else is omitted. */
const pageUrlOf = (v: unknown): string | undefined => (typeof v === "string" && /^https:\/\/linear\.app\/[^\s]{1,500}$/.test(v) ? v : undefined);

const compact = (o: Record<string, string | undefined>): Record<string, string> => Object.fromEntries(Object.entries(o).filter((e): e is [string, string] => e[1] !== undefined));

/** `data.issueCreate`, when Linear says it succeeded; otherwise `undefined` (the caller answers 502). */
export function succeeded(data: Record<string, unknown>, field: "issueCreate" | "commentCreate"): Record<string, unknown> | undefined {
  const m = data[field];
  return isObj(m) && m["success"] === true ? m : undefined;
}

export const allow = {
  issue: (m: Record<string, unknown>) => {
    const i = isObj(m["issue"]) ? m["issue"] : {};
    return compact({ id: idOf(i["id"]), identifier: identifierOf(i["identifier"]), url: pageUrlOf(i["url"]) });
  },
  comment: (m: Record<string, unknown>) => {
    const c = isObj(m["comment"]) ? m["comment"] : {};
    return compact({ id: idOf(c["id"]), url: pageUrlOf(c["url"]) });
  },
};
