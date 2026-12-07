/**
 * k9o-linear: the production dependencies of the outbound routes (src/routes.ts), the settings reads for the ingest, the
 * catch-up and the ledger purge.
 *
 * Calls to Linear go through `k9o.credentials.send` on the `linear-api` role: core adds the credential. The install's
 * settings are read per request from the install's own config route with the dispatch's plugin token
 * (function/config-reader.ts); when they cannot be read the outbound routes and the ingest refuse. A request body never
 * supplies one.
 */
import type { DispatchContext, ExtensionClient } from "@k9o/extension-runtime";
import { credentialsFetch, type CredentialsClient } from "../src/credentials.ts";
import type { DepsFor, RateTables } from "../src/routes.ts";
import type { SettingsReader } from "../src/settings.ts";
import { configSettingsReader, configValuesReader, type ConfigClient, type FetchFn } from "./config-reader.ts";

export type SettingsFor = (ctx: DispatchContext) => SettingsReader;

const configClientFor = (extensionSlug: string, ctx: DispatchContext): ConfigClient => ({
  baseUrl: ctx.client.baseUrl ?? "",
  projectSlug: ctx.client.projectSlug ?? "",
  extensionSlug: ctx.client.extensionSlug ?? extensionSlug,
  pluginToken: ctx.client.pluginToken ?? "",
});

export const defaultSettingsFor = (extensionSlug: string, fetchFn?: FetchFn): SettingsFor => (ctx) =>
  configSettingsReader(configClientFor(extensionSlug, ctx), fetchFn);

/** The raw stored values for the catch-up and the purge; `undefined` when the read failed. */
export const valuesFor = (extensionSlug: string, fetchFn?: FetchFn) => (ctx: DispatchContext): Promise<Record<string, unknown> | undefined> =>
  configValuesReader(configClientFor(extensionSlug, ctx), fetchFn).values();

export function makeDepsFor(clientFor: (ctx: DispatchContext) => ExtensionClient, settingsFor: SettingsFor = defaultSettingsFor("linear")): DepsFor {
  return (ctx) => {
    const client = clientFor(ctx);
    return {
      fetch: credentialsFetch((client as unknown as { credentials: CredentialsClient }).credentials),
      tables: client.tables as unknown as RateTables,
      settings: settingsFor(ctx),
    };
  };
}
