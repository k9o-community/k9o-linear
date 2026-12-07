/**
 * Packaged sandbox function for k9o-linear (R18 signed function image).
 *
 * Serves:
 *   - the declared `webhook_ingress` path `/linear` (`context.kind === "webhook"`). The gateway verifies `Linear-Signature`
 *     before it enqueues the frame; this function holds no signing secret and verifies nothing. The install's
 *     `enabled_event_types` setting is read per delivery: a type that is not listed is acknowledged and dropped with a
 *     count, and a setting that cannot be read throws, so the gateway retries and nothing is written. Any normal return
 *     acknowledges.
 *   - the scheduler-only routes `POST /schedules/catch-up` and `POST /schedules/ledger-purge`, and the Console route
 *     `GET /sync/status`;
 *   - the outbound routes of src/routes.ts, each one Linear call through `k9o.credentials.send` on the `linear-api` role.
 *     Core adds the credential; this function holds none.
 *
 * The registry client below is built from an inert boot context and does no
 * I/O; the plugin token is minted per dispatch and arrives on the frame, so
 * each delivery builds its own client from `ctx.client`.
 */
import { createExtensionClient, startInvokeServer, type BffHandler } from "@k9o/extension-runtime";
import { ingestWithSettings } from "../src/ingest.ts";
import { ROUTES, registerRoutes } from "../src/routes.ts";
import { retentionRawFrom } from "../src/settings.ts";
import { defaultSettingsFor, makeDepsFor, valuesFor } from "./wiring.ts";
import { CATCH_UP_PATH, credentialsCatchUpSender, makeCatchUpHandler } from "../src/catchup.ts";
import { registerBff } from "../src/bff.ts";
import { PURGE_PATH, makeLedgerPurgeHandler } from "../src/purge.ts";

const EXTENSION_SLUG = "linear";

const registry = createExtensionClient({
  context: { pluginToken: "boot-inert", baseUrl: "http://127.0.0.1:0", projectId: "boot", projectSlug: "boot" },
});

registry.webhookIngress.handle("/linear", async (delivery, ctx) => {
  const k9o = createExtensionClient({
    context: { ...ctx.client, extensionSlug: ctx.client.extensionSlug ?? EXTENSION_SLUG },
  });
  const settings = defaultSettingsFor(EXTENSION_SLUG)(ctx as never);
  return ingestWithSettings(
    { deliveryId: delivery.deliveryId, body: delivery.body, json: delivery.json },
    k9o.tables,
    async () => (await settings.read().catch(() => undefined))?.enabledEventTypes,
  );
});

// The outage catch-up, called by the platform scheduler. Its sender is built per dispatch from this request's client
// (`credentials.send`, role `linear-api`, fixed destination https://api.linear.app/graphql). Until the operator connects
// Linear and the platform holds the credential, the platform refuses the send and the run refuses and writes nothing.
const catchUp = makeCatchUpHandler<Parameters<BffHandler>[1]>({
  tablesFor: (ctx) =>
    createExtensionClient({
      context: { ...ctx.client, extensionSlug: ctx.client.extensionSlug ?? EXTENSION_SLUG },
    }).tables,
  senderFor: (ctx) =>
    credentialsCatchUpSender(
      createExtensionClient({
        context: { ...ctx.client, extensionSlug: ctx.client.extensionSlug ?? EXTENSION_SLUG },
      }).credentials,
    ),
  // The catch-up settings are read from the install's config; a read that fails is the declared defaults.
  configFor: (ctx) => valuesFor(EXTENSION_SLUG)(ctx as never),
});
registry.bff.handle(CATCH_UP_PATH, catchUp);

// The daily ledger purge, called by the platform scheduler. The retention setting is read, never written; when the read
// fails or the value is out of range the run skips and deletes nothing (the 90-day default is only for an unset value).
const purge = makeLedgerPurgeHandler<Parameters<BffHandler>[1]>({
  tablesFor: (ctx) =>
    createExtensionClient({
      context: { ...ctx.client, extensionSlug: ctx.client.extensionSlug ?? EXTENSION_SLUG },
    }).tables,
  configFor: async (ctx) => retentionRawFrom(await valuesFor(EXTENSION_SLUG)(ctx as never)),
});
registry.bff.handle(PURGE_PATH, purge);

// The Console page's sync status: reads the extension's own ledger, calls no Linear API.
registerBff(registry.bff, EXTENSION_SLUG);

// The outbound routes. Each handler builds its own client from `ctx.client`.
registerRoutes(
  registry.bff,
  ROUTES,
  makeDepsFor((ctx) => createExtensionClient({ context: { ...ctx.client, extensionSlug: ctx.client.extensionSlug ?? EXTENSION_SLUG } })),
);

startInvokeServer(registry.functions, {
  bff: registry.bff,
  hooks: registry.hooks,
  webhookIngress: registry.webhookIngress,
});
