/**
 * k9o-linear: how a request reaches Linear. One `k9o.credentials.send` on the `linear-api` role.
 *
 * Core holds the credential and adds it to the request; this extension builds no credential header and holds no
 * secret. Where the request goes is the binding's: the url string below is the one the role's destination pin accepts.
 */
import { LINEAR_ROLE } from "./catchup.ts";

export { LINEAR_ROLE };

export type CredentialsClient = {
  send(
    role: string,
    request: { method: string; url: string; headers?: Record<string, string>; body?: string },
  ): Promise<{ status: number; headers: Record<string, string>; body: Uint8Array }>;
};

export type EgressFetch = (url: string, init: { method: string; headers?: Record<string, string>; body?: string }) => Promise<Response>;

const NULL_BODY_STATUS = new Set([101, 204, 205, 304]);

/** The fetch the routes take, over `credentials.send`. A thrown error is core's own and reaches the caller as thrown. */
export function credentialsFetch(credentials: CredentialsClient, role: string = LINEAR_ROLE): EgressFetch {
  return async (url, init) => {
    const headers: Record<string, string> = { ...(init.headers ?? {}) };
    const res = await credentials.send(role, {
      method: init.method,
      url,
      headers,
      ...(typeof init.body === "string" ? { body: init.body } : {}),
    });
    const status = res.status >= 200 && res.status <= 599 ? res.status : 502;
    return new Response(NULL_BODY_STATUS.has(status) ? null : (res.body as unknown as BodyInit), { status, headers: res.headers });
  };
}
