// Backups: making one, and the list of them, from which a deployment comes back.
import { useCallback, useEffect, useState } from "react";
import type { BackupView, DeployerApi, DeploymentView } from "../../shared/contract";
import { liveDomain, TARGETS, whatOf } from "../steps";
import { Button, Dialog, ErrorPanel, Help, Page, Panel, RadioCards, TextField, useSay, type Runner } from "../ui";
import { when } from "./people";

export const sizeOf = (bytes: number): string =>
  (bytes < 1e6 ? "less than 1 MB" : bytes < 1e9 ? `${Math.round(bytes / 1e6)} MB` : `${(bytes / 1e9).toFixed(1)} GB`);

/** `changes`: looks again when it does. */
export function useBackups(api: DeployerApi, { quiet }: Pick<Runner, "quiet">, changes: unknown = null): { backups: BackupView[] | null; reload: () => void } {
  const [backups, setBackups] = useState<BackupView[] | null>(null);
  const reload = useCallback(() => quiet(api.backups().then(setBackups)), [api, quiet]);
  useEffect(() => reload(), [reload, changes]);
  return { backups, reload };
}

/** What stays at a place of the user's own. */
const withoutText = (without: BackupView["without"]): string =>
  `The ${without.join(" and the ")} ${without.length > 1 || without[0] === "files" ? "are" : "is"} not in it, because you keep ${without.length > 1 || without[0] === "files" ? "them" : "it"} at a place of your own.`;

const WhatIsInIt = () => (
  <Help question="What is in a backup?">
    <p><b>In it:</b> everything the product keeps on its server, its database, its files, and the settings of the deployment. If the app made a database or a file storage for it, a copy of that is in it too.</p>
    <p><b>Not in it:</b> the passwords and keys you typed into the Deployer, such as the one for email. You enter them again when you deploy the backup.</p>
    <p>It is one .tar.gz file that any computer can open, so you can get at your data without the Deployer.</p>
  </Help>
);

export function BackUpDialog({ api, runner, view, initial, onClose }: { api: DeployerApi; runner: Runner; view: DeploymentView; initial: "keep" | "delete"; onClose: () => void }) {
  const say = useSay();
  const [then, setThen] = useState(initial);
  const [typed, setTyped] = useState("");
  const what = whatOf(view);
  const { domain, database, storage } = view.settings;
  const cloud = view.target !== "server";
  const shared = view.sharesData.map((u) => u.name);
  const blocked = then === "delete" && shared.length > 0;
  const ready = runner.busy === null && !blocked && (then === "keep" || typed === domain);
  const without = [...(database?.kind === "own" ? ["database" as const] : []), ...(storage?.kind === "own" ? ["files" as const] : [])];
  const backUp = async () => {
    const result = await runner.call("backup", () => (then === "delete" ? api.backUp(view.id, typed) : api.backUp(view.id)));
    if (result?.ok) onClose();
  };
  return (
    <Dialog title={`Back up ${liveDomain(view)}`} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); if (ready) void backUp(); }}>
        <p>{what.Name} is <b>stopped while its data is copied</b>, so nobody can use it meanwhile. {say("The copy comes to this computer, and is checked there.")} This can take a few minutes, or hours with a lot of data.</p>
        {without.length > 0 && <p>{withoutText(without)}</p>}
        <RadioCards
          legend="And then?" dense value={then} onChange={setThen}
          choices={[
            { value: "keep", title: "Keep it running", text: `${what.Name} starts again once the data is copied.` },
            { value: "delete", title: "Delete the deployment", text: cloud ? "To stop paying for it. You can deploy it again from the backup at any time, also at another provider." : "To free your server. You can deploy it again from the backup at any time." },
          ]}
        />
        {then === "delete" && (
          <>
            {blocked ? <Panel tone="note" title="Other products use this data server"><p>{shared.join(", ")} {shared.length > 1 ? "have their databases" : "has its database"} there, so it can't be deleted.</p></Panel> : (
              <p>{cloud ? <><b>The server and everything on it are deleted</b>, but only after the app has read the whole backup without finding a fault.</> : <>{what.Name} is stopped once the backup is checked. {what.kept} also stay on the server, in the folder {view.about.dataFolder}.</>}</p>
            )}
            {view.target === "aws" && <p>AWS also keeps one last snapshot of the data disk{(database?.kind === "managed" || database?.kind === "machine") && " and of the database"} in your account, and charges a little for it until you delete it there.</p>}
            {database?.kind === "shared" && <p>Its database also stays on the data server of {view.dataServer}, until you delete that one.</p>}
            {!view.settings.dnsZone && !view.ownsDnsRecord && <p>Afterwards, remove the address record for {liveDomain(view)} where you manage the domain.</p>}
          </>
        )}
        {runner.error && <ErrorPanel error={runner.error} />}
        {then === "delete" && !blocked && <TextField label={`Type ${domain} to confirm`} value={typed} onChange={setTyped} />}
        <div className="dialog-actions">
          <Button onClick={onClose}>Cancel</Button>
          <button type="submit" className={`button ${then === "delete" ? "danger-solid" : "primary"}`} disabled={!ready}>{then === "delete" ? "Back up and delete" : "Back up now"}</button>
        </div>
      </form>
    </Dialog>
  );
}

export function Backups({ api, runner, notice, onDeploy, onBack }: {
  api: DeployerApi; runner: Runner; notice: string | null; onDeploy: (backup: BackupView) => void; onBack: () => void;
}) {
  const say = useSay();
  const { backups, reload } = useBackups(api, runner);
  const [removing, setRemoving] = useState<BackupView | null>(null);
  const [added, setAdded] = useState<BackupView | null>(null);
  const busy = runner.busy !== null;
  const add = async () => {
    setAdded(null);
    const result = await runner.call("add-backup", () => api.addBackup());
    if (!result?.ok || !result.value) return;
    setAdded(result.value);
    reload();
  };
  const remove = async ({ id }: BackupView) => {
    const result = await runner.call("remove-backup", () => api.removeBackup(id));
    if (!result?.ok) return;
    setRemoving(null);
    reload();
  };
  return (
    <>
      <Page
        title="Backups" error={removing ? null : runner.error} back={{ label: "Back", onClick: onBack, disabled: busy }}
        lead="Each one holds a deployment with its data. You can deploy it again, at the same place or another one."
      >
        {notice && <Panel tone="note"><p role="status">{notice}</p></Panel>}
        {added && <Panel tone="note"><p role="status">The backup of {added.domain} is in the list.</p></Panel>}
        <section className="panel add-here">
          <div>
            <h2>Have a backup file?</h2>
            <p>Add it to the list to deploy it. Only use files that you or your administrators saved: what is in one runs on your server.</p>
          </div>
          <Button onClick={() => void add()} disabled={busy}>{runner.busy === "add-backup" ? "Checking the file…" : "Add a backup file"}</Button>
        </section>
        {backups?.length === 0 && <p>There are no backups yet. To make one, open a deployment and choose "Back up…".</p>}
        {backups && backups.length > 0 && (
          <Panel tone="warn" title="Keep a copy somewhere else, and keep it safe">
            <p>{say("These backups are only on this computer.")} Save a copy of those that you can't lose. Anyone who has such a file can read all of its data, so look after it as you would after a password.</p>
          </Panel>
        )}
        <ul className="deployments backups">
          {backups?.map((backup) => {
            const name = `the backup of ${backup.domain} from ${when(backup.createdAt)}`;
            return (
              <li key={backup.id} className="panel">
                <div>
                  <h2>{backup.domain}</h2>
                  <p className="muted">{backup.productName}, from {TARGETS[backup.target].name}</p>
                  <p>{when(backup.createdAt)}, {sizeOf(backup.bytes)}</p>
                  {backup.without.length > 0 && <p className="muted">{withoutText(backup.without)}</p>}
                  {backup.neededBy && <p className="muted">Being put back on {backup.neededBy}</p>}
                </div>
                <div className="deployment-actions">
                  <Button kind="link" label={`Delete ${name}`} disabled={busy || backup.neededBy !== null} onClick={() => { runner.setError(null); setRemoving(backup); }}>Delete…</Button>
                  <Button label={`Save a copy of ${name}`} disabled={busy} onClick={() => void runner.call("save-backup", () => api.saveBackup(backup.id))}>Save a copy</Button>
                  <Button label={`Deploy ${name}`} disabled={busy} onClick={() => onDeploy(backup)}>{runner.busy === `deploy ${backup.id}` ? "Getting it ready…" : "Deploy again"}</Button>
                </div>
              </li>
            );
          })}
        </ul>
        <WhatIsInIt />
        <Help question="What happens when I deploy one again?">
          <p>You go through the same steps as for a new deployment, with the settings from the backup filled in, and check the plan. The app sets up a new server, then puts the data on it. Everyone signs in as before.</p>
          <p>If you choose another web address, or the server gets another IP address, the address record has to change too. The app tells you when.</p>
          <p>The backup stays in this list until you delete it.</p>
        </Help>
      </Page>
      {removing && (
        <Dialog title="Delete this backup?" onClose={() => { runner.setError(null); setRemoving(null); }}>
          <form onSubmit={(e) => { e.preventDefault(); if (!busy) void remove(removing); }}>
            <p>The backup of <b>{removing.domain}</b> from {when(removing.createdAt)} is deleted for good. Copies that you saved elsewhere stay.</p>
            {runner.error && <ErrorPanel error={runner.error} />}
            <div className="dialog-actions">
              <Button onClick={() => { runner.setError(null); setRemoving(null); }}>Keep it</Button>
              <button type="submit" className="button danger-solid" disabled={busy}>Delete</button>
            </div>
          </form>
        </Dialog>
      )}
    </>
  );
}
