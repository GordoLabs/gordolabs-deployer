// How a Deployer server installs a newer version of itself. A container can't replace itself, and one
// that could command Docker would be root on the machine. So it only leaves a note, and
// terraform/modules/bootstrap/files/self-update.sh, which the machine runs beside it, does the work and
// writes down how far it is. That script decides what may be installed: only the newest commit of the
// branch the server was set up with.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CallName } from "../main/ipc";
import type { Result, UserError } from "../shared/contract";
import { UPDATE_PROBLEMS, type Updates } from "../shared/server-contract";

const COMMIT = /^[0-9a-f]{40}$/;
/** The machine notices a note at once, unless the part that looks for it does not run. */
const PATIENCE_MS = 90_000;

/** These start to change a server. An update would cut them short. */
const CHANGES: ReadonlySet<CallName> = new Set(["apply", "resume", "destroy", "setSsh", "setWebLimit", "updateDns", "renewSetupLink", "replaceKey", "turnOff", "turnOn", "backUp"]);

export interface Updater {
  /** null: whoever set this server up also updates it. */
  view(): Updates | null;
  check(): Result<null>;
  install(commit: string): Result<null>;
  /** Why this call has to wait, if it has to. */
  holds(call: CallName): UserError | null;
}

interface Status extends Omit<Updates, "state"> {
  state: "idle" | "building" | "starting";
  answered: string;
}

/** `folder`: null when the machine offers no updates. */
export function createUpdater(folder: string | null, critical: () => boolean, now: () => number): Updater {
  let asked: { id: string; at: number; update: boolean } | null = null;

  function status(): Status | null {
    if (folder === null) return null;
    try {
      const found = JSON.parse(readFileSync(join(folder, "status/status.json"), "utf8")) as Record<string, unknown>;
      const { repository, branch, commit, newest, checkedAt, problem, state, answered } = found;
      if (found.format !== 1 || typeof repository !== "string" || !repository.startsWith("https://") || typeof branch !== "string" || typeof commit !== "string" || !COMMIT.test(commit)) return null;
      return {
        repository, branch, commit, newest: typeof newest === "string" && COMMIT.test(newest) ? newest : null,
        checkedAt: typeof checkedAt === "string" && checkedAt ? checkedAt : null,
        problem: UPDATE_PROBLEMS.find((known) => known === problem) ?? null,
        state: state === "building" || state === "starting" ? state : "idle",
        answered: typeof answered === "string" ? answered : "",
      };
    } catch {
      return null; // Not written yet, or not offered.
    }
  }

  function view(): Updates | null {
    const found = status();
    if (!found) return null;
    const { answered, ...rest } = found;
    if (asked && answered === asked.id) asked = null;
    // An hourly look may be under way, and answers nobody.
    if (!asked || rest.state !== "idle") return rest;
    return now() - asked.at < PATIENCE_MS ? { ...rest, problem: null, state: "asked" } : { ...rest, problem: "silent" };
  }

  function ask(update: string | null): Result<null> {
    const found = view();
    if (!found || folder === null) return refuse("This server can't update itself.", "Update it where it was set up.");
    if (found.state !== "idle") return refuse("An update or a check is under way already.", "Wait until it is done.");
    if (update !== null && critical()) return refuse("A server is being changed right now.", "Wait until that is done, then update the Deployer.");
    const id = randomUUID();
    try {
      const note = join(folder, "ask/.new");
      writeFileSync(note, `${update === null ? `check ${id}` : `update ${id} ${update}`}\n`, { mode: 0o600 });
      renameSync(note, join(folder, "ask/request"));
    } catch {
      return refuse("The update could not be started.", "Check that the server's disk is not full, then try again.");
    }
    asked = { id, at: now(), update: update !== null };
    return { ok: true, value: null };
  }

  return {
    view,
    check: () => ask(null),
    install: (commit) => (COMMIT.test(commit) ? ask(commit) : refuse("There is no newer version to install.", "Check for updates, then try again.")),
    holds(call) {
      if (!CHANGES.has(call)) return null;
      const found = view();
      const busy = found?.state === "building" || found?.state === "starting" || (found?.state === "asked" && asked?.update);
      return busy ? { title: "The Deployer is being updated.", hint: "Nothing was changed. Try again in a few minutes, when the update is done." } : null;
    },
  };
}

const refuse = (title: string, hint: string): Result<never> => ({ ok: false, error: { title, hint } });

/** The folder the machine shares for this, if it does. */
export const updatesFolder = (path: string | null): string | null => (path !== null && existsSync(join(path, "ask")) ? path : null);
