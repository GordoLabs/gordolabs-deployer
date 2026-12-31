// How an AI tool gets to act for an administrator, without a password or a key ever going to it: this
// server's own OAuth, for /mcp alone.
//
//   1. The tool gets a 401 from /mcp, reads /.well-known/*, and registers at POST /oauth/register.
//   2. It opens /oauth/authorize in a browser. Whoever is signed in there, second step included, sees who asks and where the
//      answer goes, and decides whether the tool may only look or also change things.
//   3. The tool gets a code for one use, and trades it at POST /oauth/token for an access token (one hour) and a refresh
//      token (one use, a new one each time).
//
// It began as a copy of DraftMesh's apps/daemon/src/oss/mcp-authorize.ts: a security fix may belong in both. What it keeps to:
//  - Nothing works until an owner has turned AI tools on, and turning them off disconnects every one.
//  - A connection ends after CONNECTION_MS, however much it is used, and with the access of its person.
//  - Registration is open, as every tool expects, so it stores nothing: a client id is its own registration, checked again at each
//    use. A tool's name is therefore only a claim. Nothing is sent to its address before a person has decided.
//  - Tokens are stored as hashes. No code, token or state gets into a log line.
//  - Client ID Metadata Documents are not offered: this server would fetch addresses that strangers choose.
import type { IncomingMessage, ServerResponse } from "node:http";
import { readJsonObjectBody, sendJson } from "../auth/json-body";
import { MetaConflictError, type MemberRecord, type MetaStore, type NewOAuthTokens, type OAuthGrantRecord } from "../auth/meta/meta-store";
import { createPendingStore } from "../auth/pending-store";
import { isValidCodeChallenge, verifyCodeChallenge } from "../auth/pkce";
import type { AuthenticatedMember } from "../auth/provider";
import { escapeHtml, hidden, layout, pageSender, PAGE_SECURITY_HEADERS, readForm, renderMessagePage, sendRedirect } from "../auth/providers/builtin-pages";
import { isLoopbackHostname } from "../auth/request-gates";
import { hashSessionToken, mintSessionToken } from "../auth/session-token";
import type { AppAccess, ConnectedApp } from "../shared/server-contract";
import { mayDeploy, PRODUCT } from "./people";

export const MCP = "/mcp";
const AUTHORIZE = "/oauth/authorize";
const TOKEN = "/oauth/token";
const REGISTER = "/oauth/register";
const RESOURCE_PATHS = ["/.well-known/oauth-protected-resource/mcp", "/.well-known/oauth-protected-resource"];
const SERVER_PATHS = ["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server/mcp"];

const ACCESS_TOKEN = "dm_oat_";
const REFRESH_TOKEN = "dm_ort_";
const CLIENT = "dm_app_";

const MINUTE = 60_000;
const REQUEST_MS = 10 * MINUTE;
const CODE_MS = MINUTE;
export const ACCESS_MS = 60 * MINUTE;
/** From the approval on. Then the person has to approve again. */
export const CONNECTION_MS = 30 * 24 * 60 * MINUTE;
/** A spent refresh token still works this long, for a tool that lost the answer or asked twice at once. */
const GRACE_MS = MINUTE;
const TOUCH_MS = MINUTE;

const BODY_LIMIT = 16 * 1024;
const NAME_LENGTH = 80;
const REDIRECTS = 10;
const REDIRECT_LENGTH = 512;
const CLIENT_LENGTH = 1200;
const STATE_LENGTH = 1024;
const TOKEN_LENGTH = 128;
/** What browsers keep of one cookie, with room for its name. */
const PARKED_LENGTH = 3800;

const SETTINGS = "deployer-apps";
const MAY = "deployer-app-access";

// --- Who asks ----------------------------------------------------------------

export interface Client {
  name: string;
  redirects: string[];
}

/** One line, without invisible characters. */
function nameOf(raw: unknown): string {
  const text = typeof raw === "string" ? raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "").trim() : "";
  let name = "";
  for (const character of text) {
    if (name.length + character.length > NAME_LENGTH) break;
    name += character;
  }
  return name.trim() || "Unnamed tool";
}

const parse = (raw: string): URL | null => (URL.canParse(raw) ? new URL(raw) : null);
const onThisComputer = (url: URL): boolean => url.protocol === "http:" && isLoopbackHostname(url.hostname);

/** Editors with a link scheme that lacks the dot RFC 8252 asks for. */
const EDITORS: ReadonlySet<string> = new Set(["cursor:", "vscode:", "vscode-insiders:", "windsurf:"]);

/** https anywhere, http on the person's own computer, or an app's own link scheme. Never javascript:, data: or file:. */
export function isRedirect(raw: unknown): raw is string {
  // Printable ASCII without spaces, quotes or a fragment: what was checked is what goes into the Location header.
  if (typeof raw !== "string" || raw.length > REDIRECT_LENGTH || !/^[!$-~]+$/.test(raw) || raw.includes("\\")) return false;
  const url = parse(raw);
  if (!url || url.username !== "" || url.password !== "") return false;
  if (url.protocol === "https:") return url.hostname !== "";
  if (url.protocol === "http:") return onThisComputer(url);
  return EDITORS.has(url.protocol) || /^[a-z][a-z0-9+-]*(\.[a-z0-9+-]+)+:$/.test(url.protocol);
}

export const writeClient = ({ name, redirects }: Client): string => CLIENT + Buffer.from(JSON.stringify([name, ...redirects])).toString("base64url");

/** null for anything writeClient() would not have written. */
export function readClient(id: string): Client | null {
  if (id.length > CLIENT_LENGTH || !id.startsWith(CLIENT)) return null;
  try {
    const found: unknown = JSON.parse(Buffer.from(id.slice(CLIENT.length), "base64url").toString("utf8"));
    if (!Array.isArray(found)) return null;
    const [name, ...redirects] = found as unknown[];
    if (typeof name !== "string" || nameOf(name) !== name || redirects.length < 1 || redirects.length > REDIRECTS || !redirects.every(isRedirect)) return null;
    return writeClient({ name, redirects }) === id ? { name, redirects } : null;
  } catch {
    return null;
  }
}

/** Exactly one it registered, except that the port on the person's own computer may be any: tools take a free one (RFC 8252). */
export function isRegistered({ redirects }: Client, asked: string): boolean {
  if (!isRedirect(asked)) return false;
  if (redirects.includes(asked)) return true;
  const url = new URL(asked);
  return onThisComputer(url) && redirects.some((known) => {
    const other = new URL(known);
    return onThisComputer(other) && other.hostname === url.hostname && other.pathname === url.pathname && other.search === url.search;
  });
}

function placeOf(redirect: string): { host: string; local: boolean } {
  const url = new URL(redirect);
  return url.protocol === "https:" ? { host: url.host, local: false } : { host: url.protocol === "http:" ? url.hostname : url.protocol.slice(0, -1), local: true };
}

// --- The server ----------------------------------------------------------------

/** A tool at work for somebody. */
export interface AppCaller {
  member: MemberRecord;
  app: string;
  access: AppAccess;
}

export interface Apps {
  on(): Promise<boolean>;
  /** Off disconnects every tool. */
  turn(on: boolean): Promise<void>;
  /** Everyone's, or one person's. */
  list(memberId?: string): Promise<ConnectedApp[]>;
  /** null when there is none like that, or it is not theirs. */
  disconnect(id: string, memberId?: string): Promise<ConnectedApp | null>;
  /** Who an access token stands for right now. */
  verify(authorization: string | undefined): Promise<AppCaller | null>;
  /** For WWW-Authenticate: where a tool learns how to sign in. */
  challenge(invalid: boolean): string;
  owns(method: string, path: string): boolean;
  /** `signIn`: where somebody without a session goes first. */
  handle(req: IncomingMessage, res: ServerResponse, path: string, who: AuthenticatedMember | null, signIn: () => Promise<string>): Promise<void>;
  /** The cookie that notes which deployment somebody wants to open, who has to sign in first. */
  park(deployment: string): string;
  /** Where somebody goes on who had to sign in first. Takes the note of it away. */
  resume(req: IncomingMessage, res: ServerResponse): string | null;
}

interface Asked {
  sessionId: string;
  memberId: string;
  clientId: string;
  client: Client;
  redirect: string;
  state: string | null;
  challenge: string;
}
type Code = Omit<Asked, "sessionId" | "state"> & { access: AppAccess };

/** The pages, open at one deployment. */
export const openAt = (deployment: string): string => `/?${new URLSearchParams({ deployment })}`;

const START_AGAIN = "Go back to the tool and connect it again.";
const ONCE = ["response_type", "client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method"];

export function createApps(opts: {
  meta: MetaStore;
  publicOrigin(): string;
  onEvent(member: MemberRecord, action: "connectApp" | "disconnectApp", about: string): void;
  now(): number;
}): Apps {
  const { meta, now } = opts;
  const origin = (): string => opts.publicOrigin().replace(/\/+$/, "");
  const asked = createPendingStore<Asked>({ ttlMs: REQUEST_MS, maxEntries: 1000, now });
  const codes = createPendingStore<Code>({ ttlMs: CODE_MS, maxEntries: 1000, now });
  const sendPage = pageSender(PRODUCT);
  const cookie = (): string => (origin().startsWith("https:") ? "__Host-dm_connect" : "dm_connect");
  const setCookie = (value: string, seconds: number): string =>
    `${cookie()}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${origin().startsWith("https:") ? "; Secure" : ""}`;

  const on = async (): Promise<boolean> => (await meta.kv.get(SETTINGS, "on"))?.value === "true";
  /** A connection without a note of its own may only look. */
  const accessOf = async (id: string): Promise<AppAccess> => ((await meta.kv.get(MAY, id))?.value === "change" ? "change" : "look");
  const endOf = (grant: OAuthGrantRecord): number => grant.createdAt + CONNECTION_MS;
  /** Somebody who may deploy, now. */
  const activeMember = async (id: string): Promise<MemberRecord | null> => {
    const member = await meta.members.get(id);
    return member && mayDeploy(member) ? member : null;
  };

  async function list(memberId?: string): Promise<ConnectedApp[]> {
    const grants = await meta.oauthGrants.list({ now: now(), ...(memberId === undefined ? {} : { memberId }) });
    const people = new Map((await meta.members.list()).map((member) => [member.id, member]));
    return Promise.all(grants.filter((grant) => endOf(grant) > now()).map(async (grant) => {
      const person = people.get(grant.memberId);
      return {
        id: grant.id, name: grant.clientName, host: grant.redirectHost, person: person?.email ?? person?.displayName ?? "", access: await accessOf(grant.id),
        connectedAt: new Date(grant.createdAt).toISOString(), lastUsedAt: grant.lastUsedAt === null ? null : new Date(grant.lastUsedAt).toISOString(),
        endsAt: new Date(endOf(grant)).toISOString(),
      };
    }));
  }

  async function end(id: string): Promise<void> {
    await meta.oauthGrants.revoke(id, now());
    await meta.kv.delete(MAY, id);
  }

  /** RFC 8707: a request that names a server has to mean this one. */
  const meantForUs = (values: string[]): boolean => values.every((value) => {
    const href = parse(value)?.href.replace(/\/$/, "");
    return href === origin() || href === `${origin()}${MCP}`;
  });

  const message = (req: IncomingMessage, res: ServerResponse, status: number, title: string, text: string): void =>
    sendPage(req, res, status, renderMessagePage({ title, message: text }));

  // --- Registration ------------------------------------------------------------

  async function register(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const refuse = (status: number, error: string, error_description: string): void => sendJson(req, res, status, { error, error_description });
    const body = await readJsonObjectBody(req, BODY_LIMIT);
    if (!body.ok) return refuse(body.status, "invalid_client_metadata", "Send the client metadata as a JSON object.");
    const { redirect_uris: uris, client_name: name, grant_types: grants } = body.value;
    if (Array.isArray(grants) && !grants.includes("authorization_code")) return refuse(400, "invalid_client_metadata", "Only the authorization_code grant is supported.");
    // A tool may list addresses for several of its editions: it learns from the answer which ones can be used.
    const redirects = Array.isArray(uris) ? [...new Set(uris.filter(isRedirect))].slice(0, REDIRECTS) : [];
    if (redirects.length === 0) return refuse(400, "invalid_redirect_uri", "redirect_uris needs an https address, a loopback http address or an app's own link scheme.");
    const client = { name: nameOf(name), redirects };
    const id = writeClient(client);
    if (id.length > CLIENT_LENGTH) return refuse(400, "invalid_client_metadata", "The name and redirect_uris are too long.");
    sendJson(req, res, 201, {
      client_id: id, client_id_issued_at: Math.floor(now() / 1000), client_name: client.name, redirect_uris: redirects,
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none",
    });
  }

  // --- The question ------------------------------------------------------------

  function questionPage(request: string, member: MemberRecord, client: Client, redirect: string): string {
    const { host, local } = placeOf(redirect);
    const choice = (value: AppAccess, title: string, text: string, checked = false): string =>
      `<label style="display:flex;gap:.6rem;align-items:start;margin:.6rem 0;font-weight:400"><input type="radio" name="access" value="${value}" style="width:auto;margin-top:.35rem"${checked ? " checked" : ""}>`
      + `<span><b>${title}</b><br><span class="muted">${text}</span></span></label>`;
    const title = `Connect ${client.name}?`;
    return layout(title,
      `<h1 style="overflow-wrap:anywhere">${escapeHtml(title)}</h1><p>This AI tool wants to work with the deployments here for you, ${escapeHtml(member.email ?? member.displayName)}.</p>`
      + `<p style="padding:.75rem;background:#f7f7f6;border-radius:6px;overflow-wrap:anywhere">${local
        ? `Your answer goes to an app on <b>your own computer</b> (${escapeHtml(host)}).` : `Your answer goes to <b>${escapeHtml(host)}</b>.`} `
      + "The tool chose its name itself, so approve only if you have just started to connect it.</p>"
      + `<form method="post" action="${AUTHORIZE}">${hidden("request", request)}`
      + '<fieldset style="border:0;margin:1rem 0 0;padding:0"><legend style="padding:0;font-weight:600">What may it do?</legend>'
      + choice("look", "Only look", "See deployments, their settings, logs and the activity.", true)
      + choice("change", "Look and make changes", "Also prepare new servers, changed settings and updates. Nothing reaches a server or costs money before a person chooses Deploy here. It can't delete a server, change who may sign in, or see a password or key.")
      + "</fieldset>"
      + '<button type="submit" name="decision" value="approve">Connect</button>'
      + '<button type="submit" name="decision" value="deny" style="margin-top:.75rem;background:none;border:1px solid #c6c6bf">Don\'t connect</button></form>'
      + '<p class="muted">The connection ends after 30 days. You can end it sooner on the AI tools page of this Deployer.</p>')
      .replace(" · DraftMesh</title>", () => ` · ${PRODUCT.name}</title>`)
      .replace("</style>", () => `${PRODUCT.look!.style}</style>`).replace("<main>", () => `<main>${PRODUCT.look!.logo}`);
  }

  function sendQuestion(res: ServerResponse, html: string): void {
    res.writeHead(200, {
      ...PAGE_SECURITY_HEADERS,
      // Without form-action: browsers apply it to where the tool's site leads on to as well, which is not known here.
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      "Content-Type": "text/html; charset=utf-8",
    });
    res.end(html);
  }

  async function ask(req: IncomingMessage, res: ServerResponse, who: AuthenticatedMember | null, signIn: () => Promise<string>): Promise<void> {
    const refuse = (text: string): void => message(req, res, 400, "This tool can't be connected", `${text} ${START_AGAIN}`);
    if (!(await on())) return message(req, res, 403, "AI tools are turned off", "An owner of this Deployer can turn them on, on its AI tools page.");
    const params = new URL(req.url ?? "/", "http://route.invalid").searchParams;
    const one = (name: string): string => params.get(name) ?? "";
    const clientId = one("client_id");
    const client = readClient(clientId);
    if (!client) return refuse("This Deployer does not recognize the tool that sent you here.");
    if (!isRegistered(client, one("redirect_uri"))) return refuse("It wants the answer to go to an address that it did not register.");
    if (
      ONCE.some((name) => params.getAll(name).length > 1) || one("response_type") !== "code" || one("code_challenge_method") !== "S256"
      || !isValidCodeChallenge(one("code_challenge")) || one("state").length > STATE_LENGTH
    ) return refuse("Its request is not valid.");
    if (!meantForUs(params.getAll("resource"))) return refuse(`It asked for another server than ${origin()}${MCP}.`);
    if (!who) {
      // The sign-in leads to the start page, which goes on from here: see resume().
      const parked = params.toString();
      const value = parked.length <= PARKED_LENGTH ? [setCookie(parked, REQUEST_MS / 1000)] : [];
      return sendRedirect(req, res, 303, await signIn(), value);
    }
    if (!mayDeploy(who.member)) return message(req, res, 403, "You are waiting for access", "An owner of this Deployer has to let you in before you can connect a tool.");
    const request = asked.put({
      sessionId: who.session.id, memberId: who.member.id, clientId, client, redirect: one("redirect_uri"), state: params.get("state"), challenge: one("code_challenge"),
    });
    sendQuestion(res, questionPage(request, who.member, client, one("redirect_uri")));
  }

  async function answer(req: IncomingMessage, res: ServerResponse, who: AuthenticatedMember | null): Promise<void> {
    const form = await readForm(req);
    if (!form.ok) return message(req, res, form.status, "Something went wrong", `That form could not be read. ${START_AGAIN}`);
    const { request = "", decision, access } = form.fields;
    // Gone from here on, whatever the answer is.
    const found = asked.take(request);
    if (!found) return message(req, res, 400, "This request has expired", START_AGAIN);
    if (!who || who.session.id !== found.sessionId || !mayDeploy(who.member) || !(await on())) {
      return message(req, res, 403, "This can't be approved", `Only the person who opened this page can answer it, while they may deploy and AI tools are turned on. ${START_AGAIN}`);
    }
    const lead = (params: Record<string, string>): void => {
      // `iss` (RFC 9207) tells the tool who answered.
      const query = new URLSearchParams({ ...params, ...(found.state === null ? {} : { state: found.state }), iss: origin() });
      sendRedirect(req, res, 303, `${found.redirect}${found.redirect.includes("?") ? "&" : "?"}${query}`);
    };
    if (decision !== "approve") return lead({ error: "access_denied" });
    const { memberId, clientId, client, redirect, challenge } = found;
    lead({ code: codes.put({ memberId, clientId, client, redirect, challenge, access: access === "change" ? "change" : "look" }) });
  }

  // --- Tokens --------------------------------------------------------------------

  function mint(): { access: string; refresh: string; stored: NewOAuthTokens } {
    const [access, refresh] = [ACCESS_TOKEN + mintSessionToken(), REFRESH_TOKEN + mintSessionToken()];
    return {
      access, refresh,
      stored: { accessHash: hashSessionToken(access), accessExpiresAt: now() + ACCESS_MS, refreshHash: hashSessionToken(refresh), refreshExpiresAt: now() + CONNECTION_MS },
    };
  }

  async function token(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const refuse = (error: string, status = 400): void => sendJson(req, res, status, { error });
    const form = await readForm(req);
    if (!form.ok) return refuse("invalid_request", form.status);
    const { grant_type: kind, client_id: clientId = "", resource, code = "", redirect_uri: redirect, code_verifier: verifier = "", refresh_token: spent = "" } = form.fields;
    if (resource !== undefined && !meantForUs([resource])) return refuse("invalid_target");
    if (!["authorization_code", "refresh_token"].includes(kind ?? "")) return refuse("unsupported_grant_type");
    const made = mint();
    if (kind === "authorization_code") {
      // Taken first, so that a wrong guess at the verifier uses it up.
      const found = codes.take(code);
      const member = found && clientId === found.clientId && redirect === found.redirect && verifyCodeChallenge(verifier, found.challenge) && (await on())
        ? await activeMember(found.memberId) : null;
      if (!found || !member) return refuse("invalid_grant");
      const grant = await meta.oauthGrants.create({
        memberId: member.id, clientId, clientName: found.client.name, redirectHost: placeOf(found.redirect).host, now: now(), tokens: made.stored,
      });
      await meta.kv.put(MAY, grant.id, found.access, null);
      opts.onEvent(member, "connectApp", `${grant.clientName} (${found.access === "change" ? "may make changes" : "only looks"})`);
    } else {
      if (!spent.startsWith(REFRESH_TOKEN) || spent.length > TOKEN_LENGTH || !(await on())) return refuse("invalid_grant");
      const result = await meta.oauthGrants.refresh({ refreshHash: hashSessionToken(spent), clientId, now: now(), graceMs: GRACE_MS, tokens: made.stored });
      if (!result.ok) {
        // Somebody else may have it: the connection is over for both.
        const member = result.error === "reused" ? await meta.members.get(result.grant.memberId) : null;
        if (result.error === "reused" && member) {
          await meta.kv.delete(MAY, result.grant.id);
          opts.onEvent(member, "disconnectApp", `${result.grant.clientName} (its sign-in was used twice)`);
        }
        return refuse("invalid_grant");
      }
      if (endOf(result.grant) <= now() || !(await activeMember(result.grant.memberId))) {
        await end(result.grant.id);
        return refuse("invalid_grant");
      }
    }
    sendJson(req, res, 200, { access_token: made.access, token_type: "Bearer", expires_in: ACCESS_MS / 1000, refresh_token: made.refresh });
  }

  return {
    on,
    list,

    async turn(wanted) {
      const entry = await meta.kv.get(SETTINGS, "on");
      try {
        await meta.kv.put(SETTINGS, "on", String(wanted), entry?.version ?? null);
      } catch (error) {
        if (!(error instanceof MetaConflictError)) throw error;
        // Two owners at once: off wins.
        if (!wanted) return this.turn(false);
      }
      if (wanted) return;
      asked.clear();
      codes.clear();
      for (const { id } of await meta.oauthGrants.list({ now: now() })) await end(id);
    },

    async disconnect(id, memberId) {
      const found = (await list(memberId)).find((app) => app.id === id);
      if (!found) return null;
      await end(id);
      return found;
    },

    async verify(authorization) {
      const raw = /^Bearer +(\S+)$/i.exec(authorization ?? "")?.[1] ?? "";
      if (!raw.startsWith(ACCESS_TOKEN) || raw.length > TOKEN_LENGTH || !(await on())) return null;
      const grant = (await meta.oauthGrants.getByAccessHash(hashSessionToken(raw), now()))?.grant;
      if (!grant || endOf(grant) <= now()) return null;
      const member = await activeMember(grant.memberId);
      if (!member) return null;
      if (grant.lastUsedAt === null || now() - grant.lastUsedAt >= TOUCH_MS) await meta.oauthGrants.touch(grant.id, now());
      return { member, app: grant.clientName, access: await accessOf(grant.id) };
    },

    challenge: (invalid) => `Bearer realm="deployer"${invalid ? ', error="invalid_token"' : ""}, resource_metadata="${origin()}${RESOURCE_PATHS[0]}"`,

    owns: (method, path) => (method === "GET" && [...RESOURCE_PATHS, ...SERVER_PATHS, AUTHORIZE].includes(path)) || (method === "POST" && [AUTHORIZE, TOKEN, REGISTER].includes(path)),

    async handle(req, res, path, who, signIn) {
      if (path === AUTHORIZE) return req.method === "POST" ? answer(req, res, who) : ask(req, res, who, signIn);
      if (!(await on())) {
        req.resume();
        return sendJson(req, res, 404, { error: "not_found" });
      }
      if (path === TOKEN) return token(req, res);
      if (path === REGISTER) return register(req, res);
      if (RESOURCE_PATHS.includes(path)) {
        return sendJson(req, res, 200, { resource: `${origin()}${MCP}`, authorization_servers: [origin()], bearer_methods_supported: ["header"], resource_name: PRODUCT.name });
      }
      sendJson(req, res, 200, {
        issuer: origin(), authorization_endpoint: origin() + AUTHORIZE, token_endpoint: origin() + TOKEN, registration_endpoint: origin() + REGISTER,
        response_types_supported: ["code"], response_modes_supported: ["query"], grant_types_supported: ["authorization_code", "refresh_token"],
        token_endpoint_auth_methods_supported: ["none"], code_challenge_methods_supported: ["S256"], authorization_response_iss_parameter_supported: true,
      });
    },

    park: (deployment) => setCookie(new URLSearchParams({ deployment }).toString(), REQUEST_MS / 1000),

    resume(req, res) {
      const parked = (req.headers.cookie ?? "").split(/;\s*/).find((pair) => pair.startsWith(`${cookie()}=`))?.slice(cookie().length + 1);
      if (!parked) return null;
      res.appendHeader("set-cookie", setCookie("", 0));
      // Always a page here, whatever the cookie says.
      const params = new URLSearchParams(parked);
      return params.has("deployment") ? openAt(params.get("deployment")!) : `${AUTHORIZE}?${params}`;
    },
  };
}
