// Only on a Deployer server: the version it runs, and a newer one.
import { useCallback, useEffect, useRef, useState } from "react";
import type { Updates } from "../../shared/server-contract";
import { Button, Dialog, ErrorPanel, Panel, type Runner } from "../ui";
import type { ServerSession } from "./people";

const POLL_MS = 3000;

export interface UpdatesState {
  /** undefined: not known yet. null: this server can't update itself. */
  updates: Updates | null | undefined;
  refresh(): Promise<void>;
}

/** Asks again and again while something is going on, also while the server is away. A new version gets its own pages. */
export function useUpdates(server: ServerSession | undefined): UpdatesState {
  const [updates, setUpdates] = useState<Updates | null>();
  const session = server?.me.access === "owner" ? server : undefined;
  const loaded = useRef<string | null>(null);
  const refresh = useCallback(async () => {
    if (!session) return;
    // Keeps what is known, in a new object, so that the next look is planned.
    const result = await session.admin.updates().catch(() => null);
    if (!result?.ok) return setUpdates((known) => known && { ...known });
    const now = result.value;
    if (now) loaded.current ??= now.commit;
    if (now && now.commit !== loaded.current && now.state === "idle") return session.reload();
    setUpdates(now);
  }, [session]);
  useEffect(() => void refresh(), [refresh]);
  useEffect(() => {
    if (!updates || updates.state === "idle") return;
    const timer = setTimeout(() => void refresh(), POLL_MS);
    return () => clearTimeout(timer);
  }, [updates, refresh]);
  return { updates, refresh };
}

export const hasUpdate = (updates: Updates | null | undefined): boolean => Boolean(updates?.newest && updates.newest !== updates.commit);

const PROBLEMS: Record<NonNullable<Updates["problem"]>, string> = {
  look: "The server could not read the repository. Check that it still exists and that its server can be reached. If it is private, its access token may have expired: enter a new one where this server was set up, and update it there once.",
  moved: "A newer version came out in the meantime, so nothing was installed. Look at it, then update.",
  build: "The new version could not be built, so nothing was changed. This is often a temporary download problem. Try again.",
  start: "The new version did not start, so the one before was put back. Your deployments are as they were. Wait for a newer version, or try again.",
  silent: "The server did not react. Update it where it was set up, which also repairs this.",
};

const short = (commit: string): string => commit.slice(0, 7);
const when = (at: string): string => new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export function UpdatesPanel({ updates, runner, onCheck, onUpdate }: { updates: Updates | null; runner: Runner; onCheck: () => void; onUpdate: () => void }) {
  if (!updates) {
    return (
      <Panel title="Version of this Deployer">
        <p>This server can't update itself. Update it where it was set up. If that was in the Deployer app, one update there also adds the button here.</p>
      </Panel>
    );
  }
  const { repository, branch, commit, newest, checkedAt, problem, state } = updates;
  const available = hasUpdate(updates);
  const idle = state === "idle";
  return (
    <Panel title="Version of this Deployer">
      <p>
        {`It runs version ${short(commit)} from ${repository}, branch ${branch}. `}
        {available ? `Version ${short(newest!)} is available.` : newest && "That is the newest."}
        {idle && checkedAt && <span className="muted">{` Last checked ${when(checkedAt)}.`}</span>}
      </p>
      {available && <p><a href={`${repository}/compare/${commit}...${newest}`} target="_blank" rel="noopener noreferrer">See what changes<span className="sr-only"> (opens a new tab)</span></a></p>}
      {!idle && (
        <p role="status">
          {state === "asked" ? "Asking the server…"
            : state === "building" ? "Building the new version. This takes a few minutes, and everything keeps working meanwhile, except starting to change a server."
              : "Starting the new version. The Deployer is away for a moment, and this page comes back by itself."}
        </p>
      )}
      {idle && problem && <p className="field-error">{PROBLEMS[problem]}</p>}
      <div className="button-row">
        {available && <Button onClick={onUpdate} disabled={!idle || runner.busy !== null}>Update the Deployer…</Button>}
        <Button onClick={onCheck} disabled={!idle || runner.busy !== null}>Check for updates</Button>
      </div>
    </Panel>
  );
}

/** Goes outside the page, which is a form. */
export function UpdateDialog({ commit, runner, onClose, onUpdate }: { commit: string; runner: Runner; onClose: () => void; onUpdate: () => void }) {
  return (
    <Dialog title={`Update the Deployer to ${short(commit)}?`} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); onUpdate(); }}>
        <p>The server builds the new version first, which takes a few minutes. Then the Deployer restarts and is away for about a minute, for everyone. Nobody is signed out, and the servers it manages keep running.</p>
        <p>If the new version does not start, the server puts this one back.</p>
        {runner.error && <ErrorPanel error={runner.error} />}
        <div className="dialog-actions">
          <Button onClick={onClose}>Not now</Button>
          <button type="submit" className="button primary" disabled={runner.busy !== null}>Update</button>
        </div>
      </form>
    </Dialog>
  );
}
