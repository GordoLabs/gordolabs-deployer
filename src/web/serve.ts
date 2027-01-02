// Puts a Deployer server together: accounts, sign-in, the manager, and the door in front of them.
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import type { ActivityInput } from "../auth/meta/meta-store";
import { openMetaStore } from "../auth/meta/open-meta-store";
import { startSessionSweep } from "../auth/session-sweep";
import type { Host } from "../main/build-manager";
import type { Manager } from "../main/manager";
import { createActivityLog } from "./activity";
import { createApps } from "./apps";
import type { WebConfig } from "./config";
import { BACKUPS, createFront, DRAFTMESH_CALLBACK, type Front } from "./front";
import { openKey } from "./key";
import { createMoves } from "./moves";
import { createPeople, PRODUCT } from "./people";
import { createPipelines } from "./pipelines";
import { createProvider, type Provider } from "./provider";
import { limitSessions } from "./session-limits";
import { createUpdater, updatesFolder } from "./updates";
import { createUploads } from "./uploads";

/** How long a stop waits for work to end. */
const SHUTDOWN_MS = 30_000;
/** The same while a server is being changed: Terraform finishes the resource it is on and writes it down. */
const SHUTDOWN_CRITICAL_MS = 15 * 60_000;

const SIGN_IN_ACTIONS: Record<string, string> = {
  "auth.login": "signIn", "auth.linked": "signIn", "auth.setup_claimed": "createOwner", "invite.accepted": "acceptInvite",
  "directory.member_added": "directoryAdded", "directory.member_enabled": "directoryAdded", "directory.member_disabled": "directoryRemoved",
};
const REQUEST_MS = 300_000;
const nameOf = (member: { email: string | null; displayName: string } | null): string => member?.email ?? member?.displayName ?? "unknown";

export type ManagerParts = Pick<Host, "edition" | "data" | "box" | "source" | "awsProfiles" | "picker" | "placeForBackup" | "chooseBackup" | "openExternal" | "copyText" | "revealFolder" | "onChange" | "onRemoved" | "draftmesh">;

export interface ServeOptions {
  buildManager(parts: ManagerParts): Manager;
  /** The bundled pages. */
  assetsDir: string;
  log(line: string): void;
  now?(): number;
}

export interface Running {
  origin: string;
  close(): Promise<void>;
}

export async function serve(config: WebConfig, { buildManager, assetsDir, log, now = Date.now }: ServeOptions): Promise<Running> {
  mkdirSync(config.data, { recursive: true, mode: 0o700 });
  const key = openKey(config, now);
  const { box } = key;
  const activity = createActivityLog(join(config.data, "activity.log"), log, () => new Date(now()));
  const builtin = config.auth.kind === "builtin";
  /** What the sign-in writes down for itself, in the words of the activity log. */
  const noted = async ({ action, actorId, detail }: ActivityInput): Promise<void> => {
    const known = SIGN_IN_ACTIONS[action];
    // With a password, that was only the first step.
    if (!known || (known === "signIn" && builtin)) return;
    const id = actorId ?? detail?.memberId;
    const member = typeof id === "string" ? await store.members.get(id) : null;
    activity.add({ who: actorId === null ? "directory" : nameOf(member), action: known, about: actorId === null ? nameOf(member) : null, ok: true });
  };
  const store = await openMetaStore("sqlite:meta.db", { baseDir: config.data });
  const meta = limitSessions(store, { sessionMs: config.session.hours * 3_600_000, idleMs: config.session.idleMinutes * 60_000 }, now,
    (input) => void noted(input).catch(() => log("A sign-in could not be written to the activity log.")));
  let origin = config.publicOrigin;
  const publicOrigin = (): string => origin ?? "http://127.0.0.1";
  let front: Front | null = null;

  let signIn: Provider | null = null;
  const people = createPeople({ meta, auth: config.auth.kind, signIn: () => signIn?.password ?? null, publicOrigin, onRevoked: (memberId) => { front?.drop({ memberId }); manager.revoked(memberId); }, now });
  const made = signIn = await createProvider(config.auth, {
    meta, publicOrigin, log, now, product: PRODUCT,
    installId: await meta.install.id(),
    onSessionRevoked: (sessionId) => front?.drop({ sessionId }),
  }, config.trustedProxy, people.revoke, { box, activity });

  const opened = new AsyncLocalStorage<{ memberId: string; url: string | null }>();
  const uploads = createUploads(now);
  const manager: Manager = buildManager({
    edition: "server",
    data: config.data,
    box,
    source: config.source,
    picker: uploads.picker,
    // The browser has the file (front.ts).
    placeForBackup: async () => null,
    chooseBackup: async () => null,
    // A profile would be one of the server's own.
    awsProfiles: async () => [],
    openExternal: async (url) => {
      const request = opened.getStore();
      if (request) request.url = url;
    },
    draftmesh: {
      person() {
        const request = opened.getStore();
        if (!request) throw new Error("Nobody asks");
        return request.memberId;
      },
      callback: () => `${publicOrigin().replace(/\/+$/, "")}${DRAFTMESH_CALLBACK}`,
    },
    // The browser sees to these.
    copyText: () => undefined,
    revealFolder: async () => undefined,
    onChange: (view) => front?.changed(view),
    onRemoved: (id) => {
      front?.removed(id);
      pipelines.forget(id);
    },
  });

  const moves = createMoves({
    dir: join(config.data, "moves"), box, manager, publicOrigin, now,
    onEvent: (action, about, ok) => activity.add({ who: "app", action, about, ok }),
  });
  const apps = createApps({ meta, publicOrigin, now, onEvent: (member, action, about) => activity.add({ who: nameOf(member), action, about, ok: true }) });
  const updater = createUpdater(updatesFolder(config.updates), () => manager.critical(), now);
  const pipelines = createPipelines({
    path: join(config.data, "ci-keys.json"), manager, holds: updater.holds, publicOrigin, networks: config.allowedNetworks, log, now,
    onEvent: (action, about, ok) => activity.add({ who: "CI server", action, about, ok }),
  });
  front = createFront({
    calls: manager, backups: manager, moves, apps, pipelines, key, provider: made.provider, people, uploads, activity, assetsDir, updater, publicOrigin, log, now,
    allowedNetworks: config.allowedNetworks,
    trustedProxy: config.trustedProxy,
    security: {
      signIn: config.auth.kind, networks: config.allowedNetworks,
      sessionHours: config.session.hours, idleMinutes: config.session.idleMinutes,
    },
    finishDraftmesh: (memberId, answer) => manager.finishDraftmesh(memberId, answer),
    async opening(memberId, work) {
      const request = { memberId, url: null as string | null };
      return { value: await opened.run(request, work), url: request.url };
    },
  });
  // The names the activity log needs, before anyone asks for the list.
  for (const view of await manager.list()) front.changed(view);
  pipelines.resume();

  const { handle } = front;
  // A backup can take longer to arrive than the 5 minutes that Node gives a request. Everything else keeps that limit.
  const server = createServer({ requestTimeout: 0, headersTimeout: 60_000 }, (req, res) => {
    const late = req.url === BACKUPS ? undefined : setTimeout(() => { if (!req.complete) req.destroy(); }, REQUEST_MS).unref();
    req.once("close", () => clearTimeout(late));
    void handle(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.bind, resolve);
  });
  origin ??= `http://${config.bind.includes(":") ? `[${config.bind}]` : config.bind}:${(server.address() as AddressInfo).port}`;

  const sweep = startSessionSweep(meta, { log, now });
  // Prints the setup link while there is no owner. A Deployer that set this server up looks for these lines.
  await made.provider.start();
  made.follow();
  if (config.resetSignIn) {
    const member = await meta.members.getByEmail(config.resetSignIn);
    if (made.password && member?.disabledAt === null) {
      log(`Open this link to choose a new password for ${config.resetSignIn} (one use, valid 24 hours). Then remove DRAFTMESH_DEPLOYER_RESET_SIGN_IN:`);
      log(await made.password.resetLink(member.id));
    } else log("DRAFTMESH_DEPLOYER_RESET_SIGN_IN names nobody who signs in here with a password, so there is no link.");
  }
  log(`DraftMesh is running at ${origin}`);

  let closing: Promise<void> | null = null;
  return {
    origin,
    close: () => closing ??= (async () => {
      server.close();
      pipelines.close();
      const critical = manager.critical();
      if (critical) log("A server is still being changed. Stopping once the current step is done, which can take a few minutes.");
      let timer: NodeJS.Timeout | undefined;
      const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, critical ? SHUTDOWN_CRITICAL_MS : SHUTDOWN_MS); });
      await Promise.race([manager.shutdown().catch(() => undefined), timeout]);
      clearTimeout(timer);
      front?.close();
      server.closeAllConnections();
      sweep.stop();
      await made.close();
      await meta.close();
    })(),
  };
}
