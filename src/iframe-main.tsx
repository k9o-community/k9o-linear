/** Entry of the Console iframe (index.html -> here): connects to the Console, then renders the page for the route it sends. */
import { useEffect, useState, type FC } from "react";
import { createRoot } from "react-dom/client";
import { GraphQLWorkbench, SyncStateDashboard, _resolveRoute } from "./console.tsx";
import { createHost, type Host } from "./ui/host.ts";
import "./ui/ui.css";

const host = createHost();

/** Follows the host's route: a later context message with another route swaps the page. */
const App: FC<{ host: Host }> = ({ host }) => {
  const [route, setRoute] = useState(() => host.getRoute());
  useEffect(() => {
    setRoute(host.getRoute());
    return host.onRoute(setRoute);
  }, [host]);
  const { view, params } = _resolveRoute(route);
  return view === "graphql" ? <GraphQLWorkbench key="graphql" host={host} params={params} /> : <SyncStateDashboard key={`state:${params["org_id"] ?? ""}`} host={host} params={params} />;
};

const el = document.getElementById("root");

if (el) {
  const root = createRoot(el);
  // Render once the Console has sent its context: until then there is no origin to talk to.
  void host.whenReady().then(() => root.render(<App host={host} />));
}
