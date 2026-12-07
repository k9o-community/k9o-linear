/**
 * k9o-linear: the outbound routes. Each makes one Linear GraphQL call through the platform's egress (`credentials.send` on
 * the `linear-api` role) and answers a closed set of fields. Both are `operator-jwt` and `PROJECT_ADMIN`; the manifest
 * declares them and test/routes.test.ts pins the declared list, openapi.yaml and this table to one another.
 *
 *   POST /issues                     POST /issues/:issue_id/comments
 *
 * What a request can and cannot do:
 *   - the document sent is fixed text (src/outbound.ts); the request supplies only values in GraphQL `variables`, checked
 *     against a pattern or a cap. `:issue_id` goes into a variable, never into a path, and must be a UUID;
 *   - the variables are built only from the fields each route lists. Every other body field is ignored, including a field
 *     named like an install setting, `host`, `url`, `assigneeId`, `projectId` or `labelIds`: a setting comes only from the
 *     install's own settings, and the destination is the role's binding;
 *   - a setting that cannot be read refuses the call; the per-minute ceiling is counted in `linear_rate_counters`, and a
 *     counter that cannot be read or written refuses the call. No call is made on any refusal.
 *
 * Not built: updating an issue, a project or a cycle, and a GraphQL passthrough.
 */
import type { BffNamespace, BffRequest, BffResponse, DispatchContext } from "@k9o/extension-runtime";
import type { EgressFetch } from "./credentials.ts";
import {
  CAPS, CREATE_COMMENT_DOCUMENT, CREATE_ISSUE_DOCUMENT, allow, callLinear, isObj, optInt, optText, succeeded, text, uuid,
  type Parsed, type RouteError,
} from "./outbound.ts";
import type { SettingsReader } from "./settings.ts";

export type RateTables = {
  query(table: string, filter?: Record<string, unknown>, opts?: { limit?: number }): Promise<{ rows: Array<Record<string, unknown>> }>;
  upsert(table: string, row: Record<string, unknown>, opts?: { conflictTarget?: string[] }): Promise<{ rowCount: number }>;
  delete?(table: string, filter: Record<string, unknown>): Promise<unknown>;
};

export type RouteDeps = {
  fetch: EgressFetch;
  tables: RateTables;
  settings: SettingsReader;
  nowMs?: () => number;
};
export type DepsFor = (ctx: DispatchContext) => RouteDeps | Promise<RouteDeps>;

export type Route = {
  method: "GET" | "POST";
  /** The declared path template, exactly as in the manifest. */
  path: string;
  run: (req: BffRequest, deps: RouteDeps) => Promise<BffResponse>;
};

/** The verified roles that may use these routes. The manifest says PROJECT_ADMIN and the host enforces it; the handler checks again and fails closed. */
export const ADMIN_ROLES: ReadonlySet<string> = new Set(["PROJECT_ADMIN", "ORG_ADMIN", "ORG_OWNER"]);
/** An operator's POST to the BFF carries at most 1 MiB. */
export const OPERATOR_BFF_MAX_BYTES = 1024 * 1024;

export const RATE_TABLE = "linear_rate_counters";

function failure(e: RouteError): BffResponse {
  return { status: e.status, body: { error: { code: e.code, message: e.message, ...(e.context !== undefined ? { context: e.context } : {}) } } };
}
const refuse = (status: number, code: string, message: string, context?: Record<string, unknown>): BffResponse => failure({ status, code, message, ...(context !== undefined ? { context } : {}) });

type Plan = {
  document: string;
  variables: Record<string, unknown>;
  field: "issueCreate" | "commentCreate";
  okStatus: number;
  answer: (m: Record<string, unknown>) => unknown;
};
type Spec = { plan: (req: BffRequest) => Parsed<Plan> };

/** One more call in this minute, or the refusal. A counter that cannot be read or written refuses (fail closed). */
async function countCall(deps: RouteDeps, limit: number): Promise<BffResponse | undefined> {
  if (limit === -1) return undefined;
  const bucket = Math.floor((deps.nowMs ?? Date.now)() / 60_000);
  try {
    const { rows } = await deps.tables.query(RATE_TABLE, { minute_bucket: bucket }, { limit: 1 });
    const row = rows.find((r) => Number(r["minute_bucket"]) === bucket);
    const used = row === undefined ? 0 : Number(row["count"]);
    if (!Number.isInteger(used) || used < 0) return refuse(503, "rate_counter_unavailable", "The call counter could not be read. Nothing was sent.");
    if (used >= limit) return refuse(429, "K9O_RATE_LIMITED", "This install's per-minute limit for Linear calls is reached. Nothing was sent.");
    await deps.tables.upsert(RATE_TABLE, { minute_bucket: bucket, count: used + 1 }, { conflictTarget: ["minute_bucket"] });
  } catch {
    return refuse(503, "rate_counter_unavailable", "The call counter could not be read or written. Nothing was sent.");
  }
  // Housekeeping only: the minute before this one is no longer needed. A failure here changes nothing.
  try {
    await deps.tables.delete?.(RATE_TABLE, { minute_bucket: bucket - 1 });
  } catch {
    // ignored
  }
  return undefined;
}

async function runOutbound(spec: Spec, req: BffRequest, deps: RouteDeps): Promise<BffResponse> {
  const settings = await deps.settings.read().catch(() => undefined);
  if (settings === undefined) return refuse(503, "settings_unavailable", "The install settings could not be read. Nothing was sent.");

  const planned = spec.plan(req);
  if (!planned.ok) return refuse(400, planned.code, planned.message);
  const plan = planned.value;

  const limited = await countCall(deps, settings.outboundApiRateLimitPerMinute);
  if (limited !== undefined) return limited;

  const result = await callLinear(deps.fetch, plan.document, plan.variables);
  if (!result.ok) return failure(result.error);
  const done = succeeded(result.data, plan.field);
  if (done === undefined) return refuse(502, "K9O_UPSTREAM_UNAVAILABLE", "Linear's answer could not be read.");
  return { status: plan.okStatus, body: plan.answer(done) };
}

const BAD_BODY = (): Parsed<never> => ({ ok: false, code: "INVALID_REQUEST_BODY", message: "a JSON object body is required" });

/** Drops the keys whose value is `undefined`, so an optional field that was not sent is not sent to Linear. */
function defined(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

const SPECS: ReadonlyArray<{ method: "GET" | "POST"; path: string; spec: Spec }> = [
  {
    method: "POST",
    path: "/issues",
    spec: {
      plan: (req) => {
        const b = req.body;
        if (!isObj(b)) return BAD_BODY();
        const teamId = uuid(b["team_id"], "team_id");
        if (!teamId.ok) return teamId;
        const title = text(b, "title", CAPS.title);
        if (!title.ok) return title;
        const description = optText(b, "description", CAPS.description);
        if (!description.ok) return description;
        const priority = optInt(b, "priority", 0, 4);
        if (!priority.ok) return priority;
        return {
          ok: true,
          value: {
            document: CREATE_ISSUE_DOCUMENT,
            field: "issueCreate",
            okStatus: 201,
            answer: (m) => allow.issue(m),
            variables: { input: defined({ teamId: teamId.value, title: title.value, description: description.value, priority: priority.value }) },
          },
        };
      },
    },
  },
  {
    method: "POST",
    path: "/issues/:issue_id/comments",
    spec: {
      plan: (req) => {
        const issueId = uuid(req.params["issue_id"], "the issue id");
        if (!issueId.ok) return issueId;
        const b = req.body;
        if (!isObj(b)) return BAD_BODY();
        const body = text(b, "body", CAPS.comment);
        if (!body.ok) return body;
        return {
          ok: true,
          value: {
            document: CREATE_COMMENT_DOCUMENT,
            field: "commentCreate",
            okStatus: 201,
            answer: (m) => allow.comment(m),
            variables: { input: { issueId: issueId.value, body: body.value } },
          },
        };
      },
    },
  },
];

export const ROUTES: readonly Route[] = SPECS.map(({ method, path, spec }) => ({ method, path, run: (req, deps) => runOutbound(spec, req, deps) }));

/**
 * One handler per path (`k9o.bff` keys by path only) that switches on the method. Every route first needs a verified operator
 * with an admin role: the host enforces the manifest's `min_role`, and this checks the verified roles again and fails closed.
 */
export function registerRoutes(bff: BffNamespace, routes: readonly Route[], depsFor: DepsFor): void {
  const byPath = new Map<string, Map<string, Route>>();
  for (const r of routes) {
    const m = byPath.get(r.path) ?? new Map<string, Route>();
    m.set(r.method, r);
    byPath.set(r.path, m);
  }
  for (const [path, methods] of byPath) {
    bff.handle(path, async (req, ctx): Promise<BffResponse> => {
      const route = methods.get(req.method.toUpperCase());
      if (route === undefined) return refuse(405, "METHOD_NOT_ALLOWED", `${req.method} is not served on ${path}`);
      if (req.operator === undefined) return refuse(401, "OPERATOR_REQUIRED", "this route needs a signed-in operator");
      if (!req.operator.roles.some((r) => ADMIN_ROLES.has(r))) return refuse(403, "FORBIDDEN", "this route needs the project role PROJECT_ADMIN");
      if (route.method === "POST" && req.body !== null && req.body !== undefined && Buffer.byteLength(JSON.stringify(req.body), "utf8") > OPERATOR_BFF_MAX_BYTES) {
        return refuse(413, "REQUEST_TOO_LARGE", "the request body is over the 1 MiB limit for a request to this route");
      }
      try {
        return await route.run(req, await depsFor(ctx));
      } catch {
        // Never echo what was thrown: it could hold a body.
        return refuse(500, "INTERNAL_ERROR", "the request could not be completed");
      }
    });
  }
}
