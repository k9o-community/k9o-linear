/**
 * linear: Console UI, served as an iframe from the extension's static bundle (`iframe/console/index.html`).
 *
 * Two views, chosen from the `route` the Console sends in its host context (the tail after /extensions/<slug>/):
 *   orgs/:org_id/state        -> SyncStateDashboard  (Architect + Scout); also the page for an empty or unknown route
 *   graphql                  -> GraphQLWorkbench    (Pathmaker + Scout)
 * Connecting, reconnecting and disconnecting Linear (the OAuth flow) belong to the Console, not to this page.
 *
 * The look is the Console's (src/ui: tokens and components). Calls to this extension's API go through the Console
 * (`host.api`), which makes them as the operator; the iframe holds no token. Outcomes of an action are Console
 * toasts; what stays true on the page is shown in the page.
 */

import { useCallback, useEffect, useRef, useState, type FC } from "react";
import { ApiError, type Host } from "./ui/host.ts";
import {
  Button, CodeBlock, EmptyState, Field, Loading, Notice, PageHeader, Panel, Pill, Stat, Textarea, TextInput,
  type PillVariant,
} from "./ui/kit.tsx";

export type ConsoleRouteProps = {
  host: Host;
  params: Record<string, string>;
};

type ConsoleRouteMap = Record<string, FC<ConsoleRouteProps>>;

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// ---------------------------------------------------------------------------
// Sync state
// ---------------------------------------------------------------------------

type BackfillStatus = "idle" | "queued" | "running" | "completed" | "failed";

type PerResourceState = {
  resource_type: string;
  last_cursor: string;
  events_consumed: number;
  last_event_at?: number;
  backfill_status?: BackfillStatus;
};

type SyncStateData = {
  installation_id: string;
  account_id: string;
  last_sync_started_at?: number;
  last_sync_completed_at?: number;
  per_resource: PerResourceState[];
};

type SyncDashState =
  | { status: "loading" }
  | { status: "loaded"; data: SyncStateData; rateLimited?: { resetAt: string } }
  | { status: "error"; message: string };

const BACKFILL_PILL: Record<BackfillStatus, { variant: PillVariant; label: string }> = {
  idle: { variant: "default", label: "Idle" },
  queued: { variant: "info", label: "Queued" },
  running: { variant: "primary", label: "Running" },
  completed: { variant: "success", label: "Completed" },
  failed: { variant: "danger", label: "Failed" },
};

export function _fmtEpoch(ts?: number): string {
  if (!ts) return "—";
  return new Date(ts * 1000).toLocaleString();
}

/** When Linear says the rate limit resets: the 503's `retryAfter`, top level or under `details`. */
export function _retryAfter(context: unknown): string {
  const c = (context ?? {}) as Record<string, unknown>;
  const details = (c["details"] ?? {}) as Record<string, unknown>;
  return String(c["retryAfter"] ?? details["retryAfter"] ?? "unknown");
}


/** True when the dashboard has no organisation to show: it then makes no API call and renders an empty state. Pure, so it is tested without rendering. */
export function _needsSelection(orgId: string | undefined): boolean {
  return !orgId || orgId.trim() === "";
}

const num = (n: number): string => n.toLocaleString();

const SyncStateDashboard: FC<ConsoleRouteProps> = ({ host, params }) => {
  const orgId = params["org_id"] ?? "";
  const [dash, setDash] = useState<SyncDashState>({ status: "loading" });
  const prevDataRef = useRef<SyncStateData | null>(null);

  const needsSelection = _needsSelection(orgId);

  const load = useCallback(async () => {
    if (_needsSelection(orgId)) return;
    setDash({ status: "loading" });
    try {
      const r = await host.api<SyncStateData>("GET", `/sync/status?installationId=${encodeURIComponent(orgId)}`);
      prevDataRef.current = r.data;
      setDash({ status: "loaded", data: r.data });
    } catch (e) {
      if (e instanceof ApiError && e.status === 503) {
        // Linear's rate limit: keep what was loaded before and say so.
        const resetAt = _retryAfter(e.context);
        if (prevDataRef.current) setDash({ status: "loaded", data: prevDataRef.current, rateLimited: { resetAt } });
        else setDash({ status: "error", message: `Linear is rate-limiting requests. Try again after ${resetAt}.` });
      } else {
        setDash({ status: "error", message: errorText(e) });
      }
    }
  }, [host, orgId]);

  useEffect(() => {
    void load();
  }, [load]);

  // Refresh every 30 s while a backfill is queued or running.
  useEffect(() => {
    if (needsSelection) return;
    const id = setInterval(() => {
      if (dash.status === "loaded" && dash.data.per_resource.some((r) => r.backfill_status === "running" || r.backfill_status === "queued")) void load();
    }, 30_000);
    return () => clearInterval(id);
  }, [dash, load, needsSelection]);

  const d = dash.status === "loaded" ? dash.data : null;

  if (needsSelection) {
    return (
      <main className="k9o-page">
        <PageHeader title="Sync state" />
        <EmptyState title="No organization selected" description="Open one from the Console to see its sync state." />
      </main>
    );
  }

  return (
    <main className="k9o-page">
      <PageHeader
        title="Sync state"
        sub={<>Organization <code>{orgId}</code></>}
        actions={<Button variant="secondary" loading={dash.status === "loading"} onClick={load}>Refresh</Button>}
      />

      {dash.status === "loaded" && dash.rateLimited && (
        <Notice variant="warning" title="Linear is rate-limiting requests">
          Showing the last loaded data. The limit resets at {dash.rateLimited.resetAt}.
        </Notice>
      )}
      {dash.status === "error" && <Notice variant="danger" title="Couldn't load the sync state">{dash.message}</Notice>}
      {dash.status === "loading" && <Loading>Loading sync state…</Loading>}

      {d && (
        <>
          <div className="k9o-stats">
            <Stat text label="Installation" value={<code>{d.installation_id}</code>} />
            <Stat text label="Account" value={<code>{d.account_id}</code>} />
            <Stat text label="Last sync started" value={_fmtEpoch(d.last_sync_started_at)} />
            <Stat text label="Last sync completed" value={_fmtEpoch(d.last_sync_completed_at)} />
          </div>

          <Panel title="Sync by resource" description="Events received and the backfill status for each Linear resource type." flush>
            {d.per_resource.length === 0 ? (
              <EmptyState title="No sync state yet" description="Resource types appear here once Linear events have been recorded for this organization." />
            ) : (
              <table className="k9o-table">
                <thead>
                  <tr>
                    <th scope="col">Resource type</th>
                    <th scope="col" className="k9o-num">Events</th>
                    <th scope="col">Last event</th>
                    <th scope="col">Backfill</th>
                    <th scope="col">Cursor</th>
                  </tr>
                </thead>
                <tbody>
                  {d.per_resource.map((r) => {
                    const pill = BACKFILL_PILL[r.backfill_status ?? "idle"] ?? { variant: "default" as PillVariant, label: String(r.backfill_status) };
                    return (
                      <tr key={r.resource_type}>
                        <td className="k9o-primary"><code>{r.resource_type}</code></td>
                        <td className="k9o-num">{num(r.events_consumed)}</td>
                        <td className="k9o-meta">{_fmtEpoch(r.last_event_at)}</td>
                        <td><Pill variant={pill.variant}>{pill.label}</Pill></td>
                        <td className="k9o-meta"><code className="k9o-cursor" title={r.last_cursor}>{r.last_cursor || "—"}</code></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </Panel>
        </>
      )}
    </main>
  );
};

// ---------------------------------------------------------------------------
// GraphQL workbench
// ---------------------------------------------------------------------------

type GraphQLResult =
  | { status: "idle" }
  | { status: "executing" }
  | { status: "success"; data: unknown; executedAt: string }
  | { status: "error"; message: string; code?: string; inline?: boolean };

const DEFAULT_QUERY = `query {
  viewer {
    id
    name
    organization {
      id
      name
      urlKey
    }
  }
}`;

/** Parses the variables box. Empty or `{}` is no variables; anything else must be a JSON object. */
export function _parseVariables(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed === "{}") return {};
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
}

const GraphQLWorkbench: FC<ConsoleRouteProps> = ({ host }) => {
  const [query, setQuery] = useState(DEFAULT_QUERY);
  const [variables, setVariables] = useState("{}");
  const [result, setResult] = useState<GraphQLResult>({ status: "idle" });
  const [saved, setSaved] = useState<{ name: string; query: string }[]>([]);
  const [saving, setSaving] = useState(false);
  const [saveName, setSaveName] = useState("");

  const execute = useCallback(async () => {
    setResult({ status: "executing" });
    const parsed = _parseVariables(variables);
    if (parsed === null) {
      setResult({ status: "error", message: "Variables must be valid JSON.", inline: false });
      return;
    }
    try {
      const r = await host.api("POST", "/graphql", { query: query.trim(), variables: parsed });
      setResult({ status: "success", data: r.data, executedAt: new Date().toISOString() });
    } catch (e) {
      if (e instanceof ApiError && e.status === 400) {
        // LINEAR_GRAPHQL_QUERY_INVALID: shown next to the query.
        setResult({ status: "error", message: e.message, code: "LINEAR_GRAPHQL_QUERY_INVALID", inline: true });
      } else {
        const code = e instanceof ApiError && e.code !== "API_ERROR" ? e.code : undefined;
        setResult(code ? { status: "error", message: errorText(e), code, inline: false } : { status: "error", message: errorText(e), inline: false });
      }
    }
  }, [host, query, variables]);

  const save = useCallback(() => {
    const name = saveName.trim();
    if (!name) return;
    setSaved((prev) => [...prev.filter((q) => q.name !== name), { name, query }]);
    setSaving(false);
    setSaveName("");
    host.toast("success", `Saved "${name}" for this session.`);
  }, [saveName, query, host]);

  const inlineError = result.status === "error" && result.inline ? result : null;

  return (
    <main className="k9o-page">
      <PageHeader
        title="GraphQL workbench"
        sub={<>Run a query against your Linear organization. Results are shown here, not written to tables.</>}
      />

      {saved.length > 0 && (
        <div className="k9o-row" aria-label="Saved queries">
          {saved.map((sq) => (
            <button key={sq.name} type="button" className="k9o-chip" onClick={() => { setQuery(sq.query); setResult({ status: "idle" }); }}>
              {sq.name}
            </button>
          ))}
        </div>
      )}

      <div className="k9o-split">
        <Field
          label="Query"
          error={inlineError ? `${inlineError.message} (${inlineError.code})` : undefined}
        >
          {(id) => <Textarea id={id} mono rows={16} value={query} onChange={setQuery} invalid={inlineError !== null} placeholder="{ viewer { id name } }" />}
        </Field>
        <Field label="Variables (JSON)">
          {(id) => <Textarea id={id} mono rows={8} value={variables} onChange={setVariables} placeholder='{ "teamId": "…" }' />}
        </Field>
      </div>

      <div className="k9o-row">
        <Button loading={result.status === "executing"} disabled={!query.trim()} onClick={execute}>Run query</Button>
        <Button variant="secondary" disabled={!query.trim()} onClick={() => setSaving(true)}>Save query</Button>
        {result.status !== "idle" && <Button variant="ghost" onClick={() => setResult({ status: "idle" })}>Clear</Button>}
      </div>

      {saving && (
        <Panel>
          <form className="k9o-row" onSubmit={(e) => { e.preventDefault(); save(); }}>
            <Field label="Query name">{(id) => <TextInput id={id} value={saveName} onChange={setSaveName} placeholder="Open issues" />}</Field>
            <Button type="submit" disabled={!saveName.trim()}>Save</Button>
            <Button variant="ghost" onClick={() => setSaving(false)}>Cancel</Button>
          </form>
        </Panel>
      )}

      {result.status === "error" && !result.inline && (
        <Notice variant="danger" title="The query failed">{result.code ? `${result.code}: ` : ""}{result.message}</Notice>
      )}

      {result.status === "success" && (
        <Panel title="Result" description={`Run at ${result.executedAt}`}>
          <CodeBlock>{JSON.stringify(result.data, null, 2)}</CodeBlock>
        </Panel>
      )}
    </main>
  );
};

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

export const CONSOLE_ROUTES_MAP: ConsoleRouteMap = {
  "/extensions-admin/linear/orgs/:org_id/state": SyncStateDashboard,
  "/extensions/linear/graphql": GraphQLWorkbench,
};

/** The page for a route string from the host context. Empty or unknown routes get the state dashboard. Pure, so it is tested without rendering. */
export function _resolveRoute(route: string | undefined): { view: "state" | "graphql"; params: Record<string, string> } {
  const tail = (route ?? "").replace(/^\/+|\/+$/g, "");
  const m = /^orgs\/([^/]+)\/state$/.exec(tail);
  if (m) {
    let orgId = m[1] ?? "";
    try {
      orgId = decodeURIComponent(orgId);
    } catch {
      /* keep the raw segment */
    }
    return { view: "state", params: { org_id: orgId } };
  }
  if (tail === "graphql") return { view: "graphql", params: {} };
  return { view: "state", params: {} };
}

export { SyncStateDashboard, GraphQLWorkbench };
export type { SyncStateData, PerResourceState, BackfillStatus };
