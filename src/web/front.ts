// The one door of a Deployer server. In this order: the name it was asked for, the networks it opens
// to, sign-in, and only then the calls. Everything but the pages of the sign-in needs a session of
// someone who may deploy.
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { PassThrough } from "node:stream";
import { pipeline } from "node:stream/promises";
import { readJsonObjectBody, sendJson } from "../auth/json-body";
import { hostAllowed, originAllowedForPost } from "../auth/request-gates";
import type { AuthenticatedMember, AuthProvider } from "../auth/provider";
import { isProxyPeerRange, normalizeAddress } from "../auth/client-rate-limit";
import { fileAt, readAsset } from "../main/assets";
import { argumentsFromJson, CALL_NAMES, dispatch, type CallName, type Calls } from "../main/ipc";
import type { Manager } from "../main/manager";
import { PARCEL_LIMIT } from "../move/parcel";
import { ASKS, MOVE_ID, type Ask } from "../move/seal";
import { renderMessagePage, sendPage } from "../auth/providers/builtin-pages";
import type { Finished } from "../draftmesh";
import type { BackupView, DeploymentView, Result } from "../shared/contract";
import { networkCheck } from "../shared/networks";
import { GRANTS, type AdminCall, type AiTools, type CallReply, type Grant, type Security, type ServerEvent } from "../shared/server-contract";
import { visitor, type ActivityLog } from "./activity";
import { MCP, openAt, type AppCaller, type Apps } from "./apps";
import type { ServerKey } from "./key";
import { answerMcp } from "./mcp";
import type { Moves } from "./moves";
import { mayDeploy, type People } from "./people";
import { CI, type Pipelines } from "./pipelines";
import { unattended } from "./session-limits";
import type { Updater } from "./updates";
import type { Uploads } from "./uploads";

/** A key file of 64 KB, written as JSON, fits. */
const BODY_LIMIT = 512 * 1024;
/** A sealed parcel, as base64. */
const SEND_LIMIT = Math.ceil(PARCEL_LIMIT * 4 / 3) + 4096;
/** The pictures of the documentation, as base64. */
const PICTURES_LIMIT = 32 * 1024 * 1024;
/** Takes a backup, and below it gives one out. */
export const BACKUPS = "/api/backups";
export const DRAFTMESH_CALLBACK = "/draftmesh/callback";
const HEARTBEAT_MS = 25_000;
const LINK_MS = 60_000;

/** These happen in the browser, or not at all. */
const NOT_HERE: ReadonlySet<CallName> = new Set(["copyText", "openLink", "pickFile", "revealFolder", "moveTo", "checkMove", "takeBack", "saveBackup", "addBackup"]);
/** These only look. The rest goes to the activity log. */
const LOOKS: ReadonlySet<string> = new Set([
  "appInfo", "list", "products", "listedProducts", "source", "checkSource", "awsProfiles", "options", "detectDns", "dnsZones", "savedKeys", "backups", "openSite", "me", "people", "activity", "security", "updates", "checkUpdates", "arrivals", "aiTools", "autoUpdates",
  // The sign-in is written down once it worked.
  "draftmesh", "draftmeshWorkspaces", "openDraftmesh", "connectDraftmesh",
]);

const HEADERS = {
  "x-content-type-options": "nosniff",
  // Not "no-referrer": with that, browsers post the sign-out form with "Origin: null", which is refused.
  "referrer-policy": "same-origin",
  "x-frame-options": "DENY",
};
const PAGE_HEADERS = {
  ...HEADERS,
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data:; connect-src 'self'; " +
    // Signing out can lead on to the identity provider.
    "base-uri 'none'; form-action 'self' https:; frame-ancestors 'none'",
};

export interface FrontOptions {
  calls: Calls;
  /** The files of backups, which are too large for a call. */
  backups: Pick<Manager, "backupFile" | "takeBackup">;
  provider: AuthProvider;
  people: People;
  uploads: Uploads;
  updater: Updater;
  moves: Moves;
  apps: Apps;
  pipelines: Pipelines;
  key: Pick<ServerKey, "apart" | "copied" | "copy" | "confirm">;
  activity: ActivityLog;
  assetsDir: string;
  publicOrigin(): string;
  allowedNetworks: string[];
  security: Omit<Security, "address" | "proxyUnknown" | "keyApart" | "keyCopied">;
  trustedProxy: boolean;
  /** Runs a call and collects the address it wants opened. */
  opening<T>(memberId: string, work: () => Promise<T>): Promise<{ value: T; url: string | null }>;
  /** A browser comes back from the sign-in to a DraftMesh. */
  finishDraftmesh(memberId: string, answer: URLSearchParams): Promise<Finished>;
  log(line: string): void;
  now(): number;
}

export interface Front {
  handle(req: IncomingMessage, res: ServerResponse): Promise<void>;
  changed(view: DeploymentView): void;
  removed(id: string): void;
  /** Ends the live connections of a session, or of everyone with that member id. */
  drop(who: { sessionId: string } | { memberId: string }): void;
  close(): void;
}

/**
 * Whose address a request comes from. Behind a proxy it is the last entry of X-Forwarded-For, the one
 * the proxy wrote itself; anything before it may be the visitor's invention. null when nobody can say.
 */
export function clientAddress(req: Pick<IncomingMessage, "socket" | "headers">, trustedProxy: boolean): string | null {
  const peer = normalizeAddress(req.socket.remoteAddress);
  if (!trustedProxy || peer === null || !isProxyPeerRange(peer)) return peer;
  return normalizeAddress([req.headers["x-forwarded-for"] ?? ""].flat().join(",").split(",").at(-1));
}

/** A proxy says whose request it passes on, and the settings do not name one. Every visitor then seems to come from the proxy. */
export const fromUnknownProxy = (req: Pick<IncomingMessage, "socket" | "headers">, trustedProxy: boolean): boolean => {
  const peer = normalizeAddress(req.socket.remoteAddress);
  return !trustedProxy && peer !== null && isProxyPeerRange(peer) && req.headers["x-forwarded-for"] !== undefined;
};

export function createFront(opts: FrontOptions): Front {
  const { calls, backups, provider, people, uploads, updater, moves, apps, pipelines, key, activity, log, now } = opts;
  const inNetwork = opts.allowedNetworks.length > 0 ? networkCheck(opts.allowedNetworks) : () => true;
  const listeners = new Set<{ res: ServerResponse; who: AuthenticatedMember; timer: NodeJS.Timeout }>();
  const links = new Map<string, { url: string; memberId: string; until: number }>();
  /** What the activity log calls a deployment. */
  const names = new Map<string, string>();

  function plain(res: ServerResponse, status: number, text: string): void {
    res.writeHead(status, { ...HEADERS, "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
    res.end(text);
  }

  function redirect(res: ServerResponse, location: string): void {
    res.writeHead(302, { ...HEADERS, location, "cache-control": "no-store" });
    res.end();
  }

  /** A signed-in person who may deploy; otherwise the answer is sent. */
  async function deployer(req: IncomingMessage, res: ServerResponse): Promise<AuthenticatedMember | null> {
    const who = await provider.authenticate(req);
    if (who && mayDeploy(who.member)) return who;
    req.resume();
    sendJson(req, res, who ? 403 : 401, { error: who ? "no_access" : "signed_out" });
    return null;
  }

  async function record({ member, app }: Pick<AuthenticatedMember, "member"> & { app?: string }, action: string, about: string | null, work: () => Promise<unknown>): Promise<unknown> {
    let ok = false;
    try {
      const value = await work();
      ok = (value as Partial<Result<unknown>> | null)?.ok !== false;
      return value;
    } finally {
      if (!LOOKS.has(action)) activity.add({ who: member.email ?? member.displayName, ...(app === undefined ? {} : { app }), action, about, ok });
    }
  }

  async function sendBackup(req: IncomingMessage, res: ServerResponse, id: string): Promise<void> {
    const who = await provider.authenticate(req);
    if (!who || !mayDeploy(who.member)) return plain(res, 403, "You are signed out of the Deployer. Sign in, then try again.");
    const file = backups.backupFile(id);
    if (!file) return plain(res, 404, "This backup is not here any more.");
    const headers = { ...HEADERS, "content-type": "application/gzip", "content-length": file.bytes, "content-disposition": `attachment; filename="${file.name}"`, "cache-control": "no-store" };
    res.writeHead(200, headers);
    if (req.method === "HEAD") return void res.end();
    // Written down before it has arrived: what somebody has of it by then is theirs.
    activity.add({ who: who.member.email ?? who.member.displayName, action: "saveBackup", about: file.name, ok: true });
    await pipeline(file.open(), res);
  }

  /** The file as it is, and not as JSON: it can be many gigabytes. */
  async function takeBackup(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const who = await deployer(req, res);
    if (!who) return;
    // Between the two, so that a file that is refused half-way does not close the connection before the answer.
    const file = new PassThrough();
    req.once("close", () => { if (!req.complete) file.destroy(new Error("The upload ended early.")); });
    const reply = await record(who, "addBackup", null, async () => {
      const error = updater.holds("addBackup");
      return error ? { ok: false, error } : backups.takeBackup(req.pipe(file));
    }) as Result<BackupView>;
    sendJson(req, res, 200, { value: reply } satisfies CallReply);
  }

  async function api(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    if (`/api/${path}` === BACKUPS) return takeBackup(req, res);
    const [kind, name = "", ...rest] = path.split("/");
    if (!name || rest.length > 0 || !["call", "admin"].includes(kind!)) {
      req.resume();
      return sendJson(req, res, 404, { error: "not_found" });
    }
    // Everyone signed in may ask who they are, to be told that they have to wait.
    const who = kind === "admin" && name === "me" ? await unattended(() => provider.authenticate(req))
      // An open page asks this again and again, with nobody at work.
      : kind === "admin" && name === "autoUpdates" ? await unattended(() => deployer(req, res)) : await deployer(req, res);
    if (!who) {
      req.resume();
      if (!res.headersSent) sendJson(req, res, 401, { error: "signed_out" });
      return;
    }
    const body = await readJsonObjectBody(req, kind === "call" && name === "saveToDraftmesh" ? PICTURES_LIMIT : BODY_LIMIT);
    if (!body.ok || !Array.isArray(body.value.args)) return sendJson(req, res, body.ok ? 400 : body.status, { error: "bad_request" });
    const { args } = body.value as { args: unknown[] };
    const reply = kind === "call" ? await call(who, name, args) : await adminCall(who, name, args, req);
    if (reply === null) return sendJson(req, res, 404, { error: "not_found" });
    sendJson(req, res, 200, reply);
  }

  /** One call for somebody, from a page or from an AI tool of theirs: checked, held back during an update, and written down. */
  function perform(who: Pick<AuthenticatedMember, "member"> & { app?: string }, name: CallName, given: unknown[]): Promise<unknown> {
    const id = typeof given[0] === "string" ? given[0] : "";
    const about = names.get(id) ?? (name === "removeProduct" ? id : name === "saveSource" || name === "addProduct" ? (given[0] as { repository?: unknown } | undefined)?.repository : null);
    return record(who, name, typeof about === "string" ? about.slice(0, 200) : null, async () => {
      const error = updater.holds(name);
      return error ? { ok: false, error } : dispatch(calls, name, argumentsFromJson(name, given));
    });
  }

  async function call(who: AuthenticatedMember, name: string, args: unknown[]): Promise<CallReply | null> {
    if (name === "pickFile") {
      const [file, content] = args;
      if (typeof file !== "string" || typeof content !== "string") throw new Error("Invalid file");
      return { value: uploads.add(file.slice(0, 200), content) };
    }
    if (!(CALL_NAMES as string[]).includes(name) || NOT_HERE.has(name as CallName)) return null;
    const { value, url } = await opts.opening(who.member.id, () => perform(who, name as CallName, args));
    if (url === null) return { value };
    for (const [key, link] of links) if (link.until <= now()) links.delete(key);
    const key = randomUUID();
    links.set(key, { url, memberId: who.member.id, until: now() + LINK_MS });
    return { value, open: `/open/${key}` };
  }

  async function adminCall(who: AuthenticatedMember, name: string, [first, second]: unknown[], req: IncomingMessage): Promise<CallReply | null> {
    if (name === "me") return { value: await people.me(who.member) };
    if (name === "activity") return { value: activity.latest() };
    const run = async (about: string | null, work: () => Promise<unknown>): Promise<CallReply> => ({
      value: who.member.role === "owner" ? await record(who, name, about, work)
        : { ok: false, error: { title: "Only an owner can do this.", hint: "Ask an owner of this Deployer." } },
    });
    if (first !== undefined && (typeof first !== "string" || first.length > 300)) throw new Error("Invalid request");
    const id = first ?? "";
    const known = async (): Promise<string> => {
      const { people: all, invites } = await people.view();
      const person = all.find((p) => p.id === id);
      return person ? person.email ?? person.name : invites.find((i) => i.id === id)?.email ?? id;
    };
    const owner = who.member.role === "owner";
    switch (name as AdminCall) {
      case "aiTools": return { value: {
        ok: true, value: { on: await apps.on(), address: opts.publicOrigin() + MCP, networks: opts.allowedNetworks, apps: await apps.list(owner ? undefined : who.member.id) } satisfies AiTools,
      } };
      case "setAiTools":
        if (id !== "on" && id !== "off") throw new Error("Invalid request");
        return run(id, async () => {
          await apps.turn(id === "on");
          return { ok: true, value: null };
        });
      case "disconnectApp": {
        const app = await apps.disconnect(id, owner ? undefined : who.member.id);
        if (app) activity.add({ who: who.member.email ?? who.member.displayName, action: name, about: `${app.name} (${app.person})`, ok: true });
        return { value: app ? { ok: true, value: null } : { ok: false, error: { title: "This tool is not connected any more.", hint: "Reload the page." } } };
      }
      case "autoUpdates": return { value: await pipelines.view(id) };
      case "makeCiKey": return run(names.get(id) ?? null, () => pipelines.make(id, who.member.email ?? who.member.displayName));
      case "removeCiKey": return run(names.get(id) ?? null, async () => pipelines.remove(id));
      case "people": return run(null, () => people.view());
      case "security": return run(null, async () => ({
        ok: true, value: { ...opts.security, keyApart: key.apart, keyCopied: key.copied(), address: clientAddress(req, opts.trustedProxy), proxyUnknown: fromUnknownProxy(req, opts.trustedProxy) } satisfies Security,
      }));
      case "copyKey": return run(null, async () => key.copy());
      case "confirmKey": return run(null, async () => key.confirm(id));
      case "updates": return run(null, async () => ({ ok: true, value: updater.view() }));
      case "checkUpdates": return run(null, async () => updater.check());
      case "updateDeployer": return run(id.slice(0, 7), async () => updater.install(id));
      case "arrivals": return run(null, async () => ({ ok: true, value: moves.arrivals() }));
      case "makeMoveCode": return run(null, async () => moves.makeCode());
      case "acceptMove": return run(moves.nameOf(id), () => moves.accept(id));
      case "refuseMove": return run(moves.nameOf(id), () => moves.refuse(id));
      case "resetSignIn": return run(await known(), () => people.resetSignIn(id, who.member.id));
      case "invite": return run(id, () => people.invite(id, who.member.id));
      case "cancelInvite": return run(await known(), () => people.cancelInvite(id));
      case "setAccess":
        if (!GRANTS.includes(second as Grant)) throw new Error("Invalid request");
        return run(`${await known()}: ${second as Grant}`, async () => {
          const result = await people.setAccess(id, second as Grant);
          // Their open pages connect again, and are asked who they are.
          if (result.ok) for (const { res, who } of listeners) if (who.member.id === id) res.end();
          return result;
        });
      default: return null;
    }
  }

  const write = (res: ServerResponse, event: ServerEvent): void => void res.write(`data: ${JSON.stringify(event)}\n\n`);

  async function events(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // An open page is not somebody at work: without this, nobody would ever be signed out for being away.
    const who = await unattended(() => deployer(req, res));
    if (!who) return;
    res.writeHead(200, { ...HEADERS, "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" });
    const timer = setInterval(() => {
      // Sessions run out, and access is taken away.
      void unattended(() => provider.authenticate(req)).then((still) => (still && mayDeploy(still.member) ? res.write(": here\n\n") : res.end()));
    }, HEARTBEAT_MS);
    const listener = { res, who, timer };
    res.on("close", () => {
      clearInterval(timer);
      listeners.delete(listener);
    });
    // Listed and added without a pause in between, so that no change is missed.
    const views = await calls.list();
    if (res.closed) return clearInterval(timer);
    listeners.add(listener);
    write(res, { type: "snapshot", views });
  }

  const broadcast = (event: ServerEvent): void => {
    for (const { res } of listeners) write(res, event);
  };

  async function open(req: IncomingMessage, res: ServerResponse, key: string): Promise<void> {
    const link = links.get(key);
    const who = await provider.authenticate(req);
    if (!link || link.until <= now() || !who || !mayDeploy(who.member) || who.member.id !== link.memberId) {
      return plain(res, 404, "This link has been used already. Go back to the Deployer and open it again.");
    }
    links.delete(key);
    redirect(res, link.url);
  }

  /** Only the person who started the sign-in can finish it, so nobody is talked into saving to somebody else's account. */
  async function draftmesh(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const who = await provider.authenticate(req);
    if (!who || !mayDeploy(who.member)) return sendPage(req, res, 403, renderMessagePage({ title: "You are signed out of the Deployer", message: "Sign in to the Deployer, then sign in to DraftMesh from there again." }));
    const { ok, address, title, message } = await opts.finishDraftmesh(who.member.id, new URL(req.url ?? "/", "http://route.invalid").searchParams);
    if (address) activity.add({ who: who.member.email ?? who.member.displayName, action: "connectDraftmesh", about: address, ok });
    sendPage(req, res, ok ? 200 : 400, renderMessagePage({ title, message }));
  }

  async function page(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    // The address that an AI tool gives out. It only shows the deployment: deploying takes the click there.
    const wanted = /^\/deployment\/([\w-]{1,64})$/.exec(pathname)?.[1];
    if (wanted !== undefined) {
      if (await provider.authenticate(req)) return redirect(res, openAt(wanted));
      res.appendHeader("set-cookie", apps.park(wanted));
      return redirect(res, (await provider.signInRedirect(req)) ?? "/");
    }
    if (pathname === "/") {
      const signIn = (await provider.authenticate(req)) ? apps.resume(req, res) : await provider.signInRedirect(req);
      if (signIn) return redirect(res, signIn);
    }
    const path = fileAt(pathname);
    const asset = path && await readAsset(opts.assetsDir, path);
    if (!asset) return plain(res, 404, "Not found");
    res.writeHead(200, { ...PAGE_HEADERS, "content-type": asset.type, "cache-control": path.startsWith("fonts/") ? "public, max-age=31536000, immutable" : "no-cache" });
    res.end(req.method === "HEAD" ? undefined : asset.body);
  }

  /** The pages of the sign-in. What they refuse is reported, without what was typed. */
  async function signInPage(req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> {
    await provider.handleRoute(req, res);
    const refused = pathname === "/auth/login" ? req.method === "POST" && [401, 429].includes(res.statusCode) : pathname === "/auth/callback" && res.statusCode >= 400;
    if (refused) activity.report({ who: "unknown", action: "signIn", about: null, ok: false });
  }

  const sending = new Set<string>();
  /**
   * The app sends a deployment, or asks how far it is. No session, no cookie and no page is involved: whoever has the code of
   * a move can prove it, and it is good for nothing but that move.
   */
  async function move(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
    const [id = "", ask = "", ...rest] = path.split("/");
    const refuse = (status: number, answer: object): void => {
      req.resume();
      sendJson(req, res, status, answer);
    };
    if (rest.length > 0 || !MOVE_ID.test(id) || !(ASKS as readonly string[]).includes(ask)) return refuse(404, { error: "not_found" });
    // Nobody can make this server read much for a move that it does not know.
    if (!moves.knows(id)) return refuse(200, { answer: JSON.stringify({ state: "unknown" }) });
    if (sending.has(id)) return refuse(409, { error: "busy" });
    sending.add(id);
    try {
      const body = await readJsonObjectBody(req, ask === "send" ? SEND_LIMIT : 4096);
      if (!body.ok) return sendJson(req, res, body.status, { error: "bad_request" });
      sendJson(req, res, 200, await moves.ask(id, ask as Ask, body.value));
    } finally {
      sending.delete(id);
    }
  }

  const oauth = async (req: IncomingMessage, res: ServerResponse, pathname: string): Promise<void> =>
    apps.handle(req, res, pathname, pathname === "/oauth/authorize" ? await provider.authenticate(req) : null, async () => (await provider.signInRedirect(req)) ?? "/");

  /** An AI tool asks. It shows a token of its own: a cookie counts for nothing here. */
  async function mcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const refuse = (status: number, error: string): void => {
      req.resume();
      sendJson(req, res, status, { error });
    };
    if (!(await apps.on())) return refuse(403, "AI tools are turned off on this Deployer. An owner can turn them on.");
    const verify = (): Promise<AppCaller | null> => apps.verify(req.headers.authorization);
    const who = await verify();
    if (!who) {
      res.setHeader("www-authenticate", apps.challenge(req.headers.authorization !== undefined));
      return refuse(401, "Sign in first.");
    }
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      return refuse(405, "Only POST works here.");
    }
    await answerMcp(req, res, who.access, {
      call: (name, args) => perform(who, name, args),
      activity: () => activity.latest(),
      askToDeploy(id) {
        activity.add({ who: who.member.email ?? who.member.displayName, app: who.app, action: "askDeploy", about: names.get(id) ?? null, ok: true });
        return `${opts.publicOrigin().replace(/\/+$/, "")}/deployment/${id}`;
      },
      still: async () => !res.closed && (await verify()) !== null,
    });
  }

  /** A CI server says that the tests of a new version passed. Its key is good for that alone, and nothing it sends beside the key is read. */
  function ci(req: IncomingMessage, res: ServerResponse): void {
    req.resume();
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      return sendJson(req, res, 405, { error: "Only POST works here." });
    }
    if (pipelines.ask(req.headers.authorization)) return sendJson(req, res, 202, { accepted: true });
    activity.report({ who: "unknown", action: "askUpdate", about: null, ok: false });
    res.setHeader("www-authenticate", "Bearer");
    sendJson(req, res, 401, { error: "This key is not right. An owner can make a new one on the deployment's page." });
  }

  let warned = false;
  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const origin = opts.publicOrigin();
    // No includeSubDomains: other names of the organization are not this server's to decide about.
    if (origin.startsWith("https:")) res.setHeader("strict-transport-security", "max-age=31536000");
    const method = req.method ?? "GET";
    const looks = method === "GET" || method === "HEAD";
    if (!hostAllowed(req.headers.host, origin)) {
      req.resume();
      return plain(res, 421, "Misdirected request");
    }
    const { pathname } = new URL(req.url ?? "/", "http://route.invalid");
    // Says nothing but that it runs, to the health check of the container and to the Deployer that set it up.
    if (looks && pathname === "/v1/health") return sendJson(req, res, 200, { ok: true });

    const address = clientAddress(req, opts.trustedProxy);
    const hidden = opts.allowedNetworks.length > 0 && fromUnknownProxy(req, opts.trustedProxy);
    if (hidden && !warned) {
      warned = true;
      log("Requests come through a proxy, so the allowed networks can't be checked and everyone is refused. Set DRAFTMESH_TRUSTED_PROXY to true if only your proxy can reach this port.");
    }
    if (opts.allowedNetworks.length > 0 && (hidden || address === null || !inNetwork(address))) {
      req.resume();
      return plain(res, 403, "This Deployer only opens from certain networks, and yours is not one of them. Connect to your organization's network, then try again.");
    }
    // The app is no web page, so it names no origin.
    if (method === "POST" && pathname.startsWith("/api/move/")) return move(req, res, pathname.slice(10));
    // Neither are AI tools. A page of another site does name one, and is refused.
    const named = req.headers.origin === undefined || originAllowedForPost(req.headers.origin, origin);
    if (pathname === MCP) {
      if (named) return mcp(req, res);
      req.resume();
      return plain(res, 403, "Refused");
    }
    if (pathname === CI && named) return ci(req, res);
    if (apps.owns(method, pathname) && (looks || pathname !== "/oauth/authorize") && named) return oauth(req, res, pathname);
    if (!looks && (method !== "POST" || !originAllowedForPost(req.headers.origin, origin))) {
      req.resume();
      return plain(res, 403, "Refused");
    }
    if (apps.owns(method, pathname)) return oauth(req, res, pathname);
    if (provider.ownsRoute(method, pathname)) return signInPage(req, res, pathname);
    if (!looks) {
      if (pathname.startsWith("/api/")) return api(req, res, pathname.slice(5));
      req.resume();
      return plain(res, 404, "Not found");
    }
    if (method === "GET" && pathname === DRAFTMESH_CALLBACK) return draftmesh(req, res);
    if (pathname === "/api/events") return events(req, res);
    if (pathname.startsWith(`${BACKUPS}/`)) return sendBackup(req, res, pathname.slice(BACKUPS.length + 1));
    if (pathname.startsWith("/open/")) return open(req, res, pathname.slice(6));
    return page(req, res, pathname);
  }

  return {
    async handle(req, res) {
      try {
        await visitor.run(clientAddress(req, opts.trustedProxy), () => route(req, res));
      } catch (error) {
        // Only the kind of error: its message can quote what somebody typed.
        log(`A request to ${(req.url ?? "").split("?")[0]!.replace(/^\/open\/.*/, "/open").slice(0, 100)} failed (${error instanceof Error ? error.name : "error"}).`);
        if (res.headersSent) return void res.destroy();
        sendJson(req, res, 500, { error: "failed" });
      }
    },
    changed(view) {
      names.set(view.id, view.settings.domain);
      broadcast({ type: "changed", view });
    },
    removed(id) {
      names.delete(id);
      broadcast({ type: "removed", id });
    },
    drop(who) {
      for (const { res, who: { session, member } } of listeners) {
        if ("sessionId" in who ? session.id === who.sessionId : member.id === who.memberId) res.end();
      }
    },
    close() {
      for (const { res } of listeners) res.end();
    },
  };
}
