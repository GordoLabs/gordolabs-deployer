// Signing in to a DraftMesh, the way its AI tools do (the MCP authorization specification): the address is all it takes. The
// server says who signs people in, this Deployer registers there, and a person approves it in their browser (PKCE, no secret).
import { codeChallengeS256, generateCodeVerifier, generateState } from "../auth/pkce";
import { DeployError } from "../shared/internal";

const TIMEOUT_MS = 30_000;
const LONGEST = 8 * 1024 * 1024;
const NAME = "GordoLabs Deployer";

/** What it takes to get new tokens. */
export interface Client {
  id: string;
  /** Some identity providers give one to every app. */
  secret?: string;
  issuer: string;
  tokenEndpoint: string;
}

export interface Tokens {
  access: string;
  refresh: string | null;
  /** In milliseconds. null: it was not said. */
  until: number | null;
}

/** A sign-in that a person has to finish in the browser. */
export interface Started {
  url: string;
  state: string;
  verifier: string;
  redirectUri: string;
  client: Client;
}

export const noAnswer = (address: string): DeployError => new DeployError({
  title: "This DraftMesh did not answer.",
  hint: `Check that ${address} is the address you open DraftMesh at, and that the Deployer may reach it, then try again.`,
});
export const signInAgain = (): DeployError => new DeployError({ title: "You are signed out of DraftMesh.", hint: "Sign in to DraftMesh again, then save." });
const cannotConnect = (): DeployError => new DeployError({
  title: "This DraftMesh does not let apps sign in.",
  hint: "Its sign-in provider has to let apps register themselves. DraftMesh's own sign-in and WorkOS can do that. Ask whoever looks after this DraftMesh.",
});

const local = (url: URL): boolean => url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);

/** Where a DraftMesh is, from whatever part of its address somebody pasted; null when it can't be one. */
export function addressOf(typed: string, allowLocal: boolean): string | null {
  const text = typed.trim();
  const full = /^[a-z]+:\/\//i.test(text) ? text : `https://${text}`;
  const url = text !== "" && URL.canParse(full) ? new URL(full) : null;
  if (!url || url.username || url.password || !url.hostname) return null;
  return url.protocol === "https:" || (allowLocal && local(url)) ? url.origin : null;
}

export interface Answer { status: number; type: string; text: string }

/** Every request to a DraftMesh or its identity provider. It follows no redirect, which could carry a token elsewhere. */
export async function ask(fetchFn: typeof fetch, address: string, url: string, init: RequestInit = {}): Promise<Answer> {
  try {
    const response = await fetchFn(url, { ...init, redirect: "error", credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS) });
    const text = await response.text();
    if (text.length > LONGEST) throw new Error("Too long");
    return { status: response.status, type: response.headers.get("content-type") ?? "", text };
  } catch {
    // The original error is dropped on purpose: it can quote a request.
    throw noAnswer(address);
  }
}

function object({ status, text }: Answer): Record<string, unknown> | null {
  if (status < 200 || status > 299) return null;
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const trim = (url: string): string => url.replace(/\/+$/, "");

export function createOAuth(fetchFn: typeof fetch, now: () => number) {
  /** An address that the DraftMesh names. Plain http only where the DraftMesh itself is on this computer. */
  const safe = (value: unknown, address: string): string => {
    if (typeof value !== "string" || !URL.canParse(value)) throw cannotConnect();
    const url = new URL(value);
    if (url.protocol !== "https:" && !(local(url) && local(new URL(address)))) throw cannotConnect();
    return value;
  };

  async function provider(address: string): Promise<Record<string, unknown>> {
    const resource = object(await ask(fetchFn, address, `${address}/.well-known/oauth-protected-resource/mcp`));
    if (!resource) {
      // Without this page it can be something else, or a DraftMesh whose sign-in can't do it.
      const { status } = await ask(fetchFn, address, `${address}/mcp`, { method: "POST" });
      throw status === 401 ? cannotConnect() : new DeployError({ title: "There is no DraftMesh at this address.", hint: "Enter the address you open DraftMesh at in your browser, such as https://docs.example.com." });
    }
    if (resource.resource !== `${address}/mcp`) throw new DeployError({ title: "This DraftMesh is set up for another address.", hint: "Use the address it was set up with, which is the one in the links it sends." });
    const issuer = safe(Array.isArray(resource.authorization_servers) ? resource.authorization_servers[0] : null, address);
    const { origin, pathname } = new URL(issuer);
    const path = trim(pathname);
    for (const url of [`${origin}/.well-known/oauth-authorization-server${path}`, `${trim(issuer)}/.well-known/openid-configuration`]) {
      const found = object(await ask(fetchFn, address, url));
      if (found && typeof found.issuer === "string" && trim(found.issuer) === trim(issuer)) return found;
    }
    throw cannotConnect();
  }

  async function tokens(address: string, client: Client, form: Record<string, string>): Promise<Tokens> {
    const answer = await ask(fetchFn, address, client.tokenEndpoint, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams({ ...form, client_id: client.id, ...(client.secret ? { client_secret: client.secret } : {}), resource: `${address}/mcp` }).toString(),
    });
    // A server in trouble, and not one that refuses: what was given stays good.
    if (answer.status >= 500 || answer.status === 429) throw noAnswer(address);
    const body = object(answer);
    if (!body || typeof body.access_token !== "string" || !/^[\x21-\x7e]+$/.test(body.access_token)) throw signInAgain();
    return {
      access: body.access_token, refresh: typeof body.refresh_token === "string" ? body.refresh_token : null,
      until: typeof body.expires_in === "number" ? now() + body.expires_in * 1000 : null,
    };
  }

  return {
    async start(address: string, redirectUri: string): Promise<Started> {
      const about = await provider(address);
      const methods = about.code_challenge_methods_supported;
      if (!Array.isArray(methods) || !methods.includes("S256")) throw cannotConnect();
      const endpoint = new URL(safe(about.authorization_endpoint, address));
      const tokenEndpoint = safe(about.token_endpoint, address);
      const registered = object(await ask(fetchFn, address, safe(about.registration_endpoint, address), {
        method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ client_name: NAME, redirect_uris: [redirectUri], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" }),
      }));
      if (typeof registered?.client_id !== "string") throw cannotConnect();
      const client: Client = { id: registered.client_id, issuer: about.issuer as string, tokenEndpoint, ...(typeof registered.client_secret === "string" ? { secret: registered.client_secret } : {}) };
      const [state, verifier] = [generateState(), generateCodeVerifier()];
      const request = { response_type: "code", client_id: client.id, redirect_uri: redirectUri, state, code_challenge: codeChallengeS256(verifier), code_challenge_method: "S256", resource: `${address}/mcp` };
      for (const [name, value] of Object.entries(request)) endpoint.searchParams.set(name, value);
      // Identity providers give no refresh token without it. DraftMesh itself knows no scopes.
      if (Array.isArray(about.scopes_supported) && about.scopes_supported.includes("offline_access")) endpoint.searchParams.set("scope", ["openid", "offline_access"].filter((scope) => (about.scopes_supported as unknown[]).includes(scope)).join(" "));
      return { url: endpoint.href, state, verifier, redirectUri, client };
    },
    finish: (address: string, { client, verifier, redirectUri }: Started, code: string): Promise<Tokens> =>
      tokens(address, client, { grant_type: "authorization_code", code, code_verifier: verifier, redirect_uri: redirectUri }),
    async renew(address: string, client: Client, refresh: string): Promise<Tokens> {
      const fresh = await tokens(address, client, { grant_type: "refresh_token", refresh_token: refresh });
      return { ...fresh, refresh: fresh.refresh ?? refresh };
    },
  };
}
