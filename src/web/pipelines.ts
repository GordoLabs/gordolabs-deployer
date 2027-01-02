// Updates that a CI server asks for once the tests of a new version have passed. Whoever has the key of a deployment can say
// one thing with it: "look again". What is new, and whether its checks passed, this server asks the code host itself. So a key in
// the wrong hands brings nothing that the repository would not have brought anyway, and the plan of a production server still waits for a person.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { CallName } from "../main/ipc";
import type { Manager } from "../main/manager";
import { writeAtomic } from "../engine/files";
import { ENVIRONMENTS, type DeploymentView, type Environment, type Result, type UserError } from "../shared/contract";
import type { AutoUpdates } from "../shared/server-contract";

/** Where a CI server asks. */
export const CI = "/ci/deploy";
const PREFIX = "ci_";
const KEY = /^Bearer (ci_[A-Za-z0-9_-]{43})$/;
/** How long after a request the checks may take to finish. */
const PATIENCE_MS = 30 * 60_000;
/** Until the next look. Without an access token, GitHub answers only 60 requests an hour, and a look takes three. */
const PAUSES_MS = [3_000, 15_000, 30_000, 60_000];
const PAUSE_MS = 120_000;

interface Saved {
  /** Of the key, which is shown once and kept nowhere. */
  hash: string;
  /** The label that the deployment had when an owner made the key. With another one it does not deploy by itself: AI tools can change labels. */
  environment: Environment | null;
  madeAt: string;
  madeBy: string;
  lastUsedAt: string | null;
  /** When it was last asked, as long as that has led to nothing. */
  waitingSince: string | null;
  last: AutoUpdates["last"];
}

export interface Pipelines {
  view(id: string): Promise<Result<AutoUpdates>>;
  /** Makes a key, in place of the one before. It is shown once. */
  make(id: string, by: string): Promise<Result<{ key: string }>>;
  remove(id: string): Result<null>;
  /** The key of a request is right, and the deployment will be looked at. */
  ask(authorization: string | undefined): boolean;
  /** The deployment is gone. */
  forget(id: string): void;
  /** Goes on with what was asked before the server stopped. */
  resume(): void;
  close(): void;
}

export interface PipelinesOptions {
  path: string;
  manager: Pick<Manager, "list" | "lookForUpdate" | "updateAfterChecks">;
  /** Why a call has to wait, if it has to (updates.ts). */
  holds(call: CallName): UserError | null;
  publicOrigin(): string;
  networks: string[];
  onEvent(action: "askUpdate" | "autoDeploy" | "autoPlan" | "autoStop", about: string | null, ok: boolean): void;
  log(line: string): void;
  now(): number;
}

const hashOf = (key: string): string => createHash("sha256").update(key).digest("hex");
const refuse = (title: string, hint: string): Result<never> => ({ ok: false, error: { title, hint } });

/** The label with which a deployment updates by itself, if it does. */
const aloneAs = (environment: Environment | null): Environment | null => (environment === "dev" || environment === "staging" ? environment : null);

function read(path: string): Map<string, Saved> {
  try {
    const found = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as { version?: unknown; keys?: Record<string, Saved> } : {};
    if (found.version !== 1 || !found.keys) return new Map();
    return new Map(Object.entries(found.keys).filter(([, { hash, environment }]) =>
      /^[0-9a-f]{64}$/.test(hash) && (environment === null || ENVIRONMENTS.includes(environment))));
  } catch {
    return new Map(); // Then no key is good any more, and an owner makes new ones.
  }
}

export function createPipelines(opts: PipelinesOptions): Pipelines {
  const { path, manager, now } = opts;
  const all = read(path);
  /** `looks`: since it was last asked. */
  const waiting = new Map<string, { looks: number; timer: NodeJS.Timeout | null; busy: boolean }>();
  let closed = false;

  const save = (): void => writeAtomic(path, `${JSON.stringify({ version: 1, keys: Object.fromEntries(all) }, null, 2)}\n`);
  const at = (): string => new Date(now()).toISOString();
  const find = async (id: string): Promise<DeploymentView | undefined> => (await manager.list()).find((view) => view.id === id);

  function plan(id: string): void {
    const wait = waiting.get(id);
    if (!wait || closed || wait.busy) return;
    if (wait.timer) clearTimeout(wait.timer);
    wait.timer = setTimeout(() => void look(id), PAUSES_MS[wait.looks] ?? PAUSE_MS).unref();
  }

  function stop(id: string): void {
    const timer = waiting.get(id)?.timer;
    if (timer) clearTimeout(timer);
    waiting.delete(id);
  }

  /** What one look leads to. null: look again later. */
  async function outcome(id: string, saved: Saved): Promise<AutoUpdates["last"]> {
    const late = now() - Date.parse(saved.waitingSince ?? "") > PATIENCE_MS;
    const done = (state: NonNullable<AutoUpdates["last"]>["state"], commit: string | null, why: string | null = null) => ({ at: at(), state, commit, why });
    const found = await manager.lookForUpdate(id);
    if (!found.ok) return done("stopped", null, `${found.error.title} ${found.error.hint}`);
    const { checks, commit } = found.value;
    if (checks === "current") return done("current", commit);
    if (checks === "failed") return done("stopped", commit, "A check of this version failed.");
    if (checks !== "passed" || commit === null) {
      return !late ? null : done("stopped", commit, {
        running: "The checks did not finish within half an hour.",
        none: "Nobody reported a check of this version.",
        unreadable: "The checks could not be read. If the repository is private, its access token may need more: on GitHub, permission to read commit statuses and Actions.",
        passed: "The repository could not be read.",
      }[checks]);
    }
    const busy = opts.holds("apply");
    if (busy) return late ? done("stopped", commit, `${busy.title} ${busy.hint}`) : null;
    // Taken away or replaced while the code host was asked.
    if (all.get(id) !== saved || closed) return null;
    const result = await manager.updateAfterChecks(id, commit, aloneAs(saved.environment));
    if (!result.ok) return done("stopped", commit, `${result.error.title} ${result.error.hint}`);
    const { state, why } = result.value;
    if (state === "later") return late ? done("stopped", commit, "Something else was going on for half an hour.") : null;
    return done(state, commit, why);
  }

  async function look(id: string): Promise<void> {
    const wait = waiting.get(id);
    const saved = all.get(id);
    if (!wait || !saved || closed) return;
    wait.busy = true;
    wait.timer = null;
    wait.looks++;
    const { looks } = wait;
    try {
      const last = await outcome(id, saved);
      if (last) {
        const about = (await find(id))?.settings.domain ?? null;
        if (last.state === "deploying") opts.onEvent("autoDeploy", about, true);
        else if (last.state === "waits") opts.onEvent("autoPlan", about, true);
        else if (last.state === "stopped") opts.onEvent("autoStop", about, false);
        if (all.get(id) !== saved) return;
        saved.last = last;
        // Asked again meanwhile, perhaps for a newer version.
        if (wait.looks === looks) {
          saved.waitingSince = null;
          stop(id);
        }
        save();
      }
    } catch (error) {
      opts.log(`An automatic update could not go on (${error instanceof Error ? error.name : "error"}).`);
    } finally {
      wait.busy = false;
      if (waiting.get(id) === wait) plan(id);
    }
  }

  function begin(id: string): void {
    const wait = waiting.get(id);
    if (wait) wait.looks = 0;
    else waiting.set(id, { looks: 0, timer: null, busy: false });
    plan(id);
  }

  return {
    async view(id) {
      const view = await find(id);
      if (!view) return refuse("This deployment is no longer in the list.", "Go back to the list and choose another one.");
      const saved = all.get(id);
      return {
        ok: true,
        value: {
          address: opts.publicOrigin().replace(/\/+$/, "") + CI, networks: opts.networks,
          key: saved ? { madeAt: saved.madeAt, madeBy: saved.madeBy, lastUsedAt: saved.lastUsedAt, environment: saved.environment } : null,
          alone: saved !== undefined && aloneAs(saved.environment) !== null && saved.environment === view.environment,
          waiting: saved?.waitingSince != null,
          last: saved?.last ?? null,
        },
      };
    },

    async make(id, by) {
      const view = await find(id);
      if (!view) return refuse("This deployment is no longer in the list.", "Go back to the list and choose another one.");
      if (view.product === "deployer" || view.settings.image.kind !== "release") return refuse("This deployment can't update by itself.", "That works for products that are installed from a repository.");
      const key = PREFIX + randomBytes(32).toString("base64url");
      stop(id);
      all.set(id, { hash: hashOf(key), environment: view.environment, madeAt: at(), madeBy: by, lastUsedAt: null, waitingSince: null, last: null });
      save();
      return { ok: true, value: { key } };
    },

    remove(id) {
      stop(id);
      if (all.delete(id)) save();
      return { ok: true, value: null };
    },

    ask(authorization) {
      const key = KEY.exec(authorization ?? "")?.[1];
      if (!key || closed) return false;
      const given = Buffer.from(hashOf(key), "hex");
      const id = [...all].find(([, { hash }]) => timingSafeEqual(Buffer.from(hash, "hex"), given))?.[0];
      if (id === undefined) return false;
      const saved = all.get(id)!;
      // Once per round, so that a key can't fill the activity log.
      if (saved.waitingSince === null) void find(id).then((view) => opts.onEvent("askUpdate", view?.settings.domain ?? null, true), () => undefined);
      saved.lastUsedAt = saved.waitingSince = at();
      save();
      begin(id);
      return true;
    },

    forget(id) {
      stop(id);
      if (all.delete(id)) save();
    },

    resume() {
      for (const [id, { waitingSince }] of all) if (waitingSince !== null) begin(id);
    },

    close() {
      closed = true;
      for (const id of [...waiting.keys()]) stop(id);
    },
  };
}
