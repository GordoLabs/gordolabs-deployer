// Only on a Deployer server: lets a CI server ask for an update of one deployment, once the tests of a new version have passed.
import { useCallback, useEffect, useState } from "react";
import { ENVIRONMENT_NAMES, type DeployerApi, type DeploymentView } from "../../shared/contract";
import type { AutoUpdates } from "../../shared/server-contract";
import { Button, CopyRow, Dialog, ErrorPanel, LinkButton, useRunner } from "../ui";
import { when, type ServerSession } from "./people";

/** How often the page asks what became of a request. */
const ASK_AGAIN_MS = 15_000;

/** Why a plan waits for somebody, as the end of a sentence. */
function whyWaits({ key }: AutoUpdates, { environment }: DeploymentView): string {
  if (environment === "production") return "because this is a production server";
  if (environment === null) return "because this deployment is not labeled Dev or Staging";
  const made = key?.environment ? `labeled ${ENVIRONMENT_NAMES[key.environment]}` : "without a label";
  return `because the key was made when the deployment was ${made}. Make a new key to let it deploy by itself`;
}

function lastText({ at, state, commit, why }: NonNullable<AutoUpdates["last"]>): string {
  const version = commit ? `version ${commit.slice(0, 7)}` : "the newest version";
  const what = {
    current: `${version} was running already.`,
    deploying: `started to deploy ${version}.`,
    waits: `checked the plan for ${version}, which waits for a person. ${why ?? ""}`,
    stopped: `did not update. ${why ?? ""}`,
  }[state];
  return `Last request, ${when(at)}: ${what}`.trim();
}

export function AutoUpdatesSection({ api, session: { admin, me }, view, disabled }: { api: DeployerApi; session: ServerSession; view: DeploymentView; disabled: boolean }) {
  const owner = me.access === "owner";
  const runner = useRunner();
  const { quiet, setError } = runner;
  const [found, setFound] = useState<AutoUpdates | null>(null);
  const [asking, setAsking] = useState<"make" | "off" | null>(null);
  const [key, setKey] = useState<string | null>(null);
  const { id, environment, releaseCommit } = view;
  const load = useCallback(() => quiet(admin.autoUpdates(id).then((result) => {
    if (result.ok) setFound(result.value);
  })), [admin, id, quiet]);
  useEffect(() => { void load(); }, [load, environment, releaseCommit]);
  const on = found !== null && found.key !== null;
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => void load(), ASK_AGAIN_MS);
    return () => clearInterval(timer);
  }, [on, load]);

  const busy = disabled || runner.busy !== null;
  const close = () => { setError(null); setAsking(null); setKey(null); };
  const open = (what: "make" | "off") => { setError(null); setAsking(what); };
  const make = async () => {
    const made = await runner.call("make", () => admin.makeCiKey(id));
    if (made?.ok) setKey(made.value.key);
    void load();
  };
  const turnOff = async () => {
    if (!(await runner.call("off", () => admin.removeCiKey(id)))?.ok) return;
    close();
    void load();
  };
  const alone = environment === "dev" || environment === "staging";

  return (
    <section>
      <div>
        <h2>Updates after the tests pass</h2>
        {!found ? <p role="status">Loading…</p> : !found.key ? (
          <p>
            A CI server, such as Woodpecker, can ask for an update once the tests of a new version have passed.{" "}
            {alone ? "This server then updates by itself." : "The plan then waits here until somebody deploys it. Only servers labeled Dev or Staging update by themselves."}
            {!owner && " An owner of this Deployer can turn this on."}
          </p>
        ) : (
          <>
            <p>
              {found.alone ? "When your CI server asks and the checks have passed, this server updates by itself. A plan that changes more than the server waits for a person."
                : `When your CI server asks and the checks have passed, the plan waits here for a person, ${whyWaits(found, view)}.`}
            </p>
            <p role="status">
              {found.waiting ? "It was asked for an update, and waits for the checks or for other work to finish."
                : found.last ? lastText(found.last) : found.key.lastUsedAt ? `The key was last used ${when(found.key.lastUsedAt)}.` : "The key has not been used yet."}
            </p>
          </>
        )}
      </div>
      {owner && found && (
        <div className="button-stack">
          <Button onClick={() => open("make")} disabled={busy}>{on ? "Make a new key…" : "Turn on…"}</Button>
          {on && <Button label="Turn off updates after the tests pass" onClick={() => open("off")} disabled={busy}>Turn off…</Button>}
        </div>
      )}
      {/* Without forms: the page around this section is one, and browsers drop a form within a form. */}
      {asking === "make" && found && (
        <Dialog title={key ? "Give this to your CI server" : on ? "Make a new key?" : "Let a CI server ask for updates?"} onClose={close}>
          {key ? (
            <div className="dialog-body">
              <p>Save the key as a secret in your CI server now. It is shown only this once.</p>
              <dl className="copy-list">
                <CopyRow api={api} runner={runner} label="Address" value={found.address} />
                <CopyRow api={api} runner={runner} label="Key" value={key} />
              </dl>
              {found.networks.length > 0 && <p>Only {found.networks.join(", ")} can reach this Deployer, so the CI server has to connect from there.</p>}
              <p><LinkButton api={api} link="ci-updates" runner={runner}>See an example for Woodpecker</LinkButton></p>
              {runner.error && <ErrorPanel error={runner.error} />}
              <div className="dialog-actions"><Button onClick={close}>Done</Button></div>
            </div>
          ) : (
            <div className="dialog-body">
              <p>
                You get a key that can only ask for an update of this deployment. The Deployer then looks at the repository itself: nothing happens unless there is
                a newer version whose checks have all passed.
              </p>
              <p>{alone ? `Because it is labeled ${ENVIRONMENT_NAMES[environment!]}, it deploys without a click. Whoever can change the branch ${view.branch} then decides what runs here.`
                : "You still deploy each update yourself. The plan waits here until you do."}</p>
              {on && <p>The key from before stops working.</p>}
              {runner.error && <ErrorPanel error={runner.error} />}
              <div className="dialog-actions">
                <Button onClick={close}>Cancel</Button>
                <button type="button" className="button primary" onClick={() => void make()} disabled={runner.busy !== null}>Make the key</button>
              </div>
            </div>
          )}
        </Dialog>
      )}
      {asking === "off" && (
        <Dialog title="Turn off updates after the tests pass?" onClose={close}>
          <div className="dialog-body">
            <p>The key stops working right away. An update that is already being deployed continues. You can still update from this page.</p>
            {runner.error && <ErrorPanel error={runner.error} />}
            <div className="dialog-actions">
              <Button onClick={close}>Keep it on</Button>
              <button type="button" className="button danger-solid" onClick={() => void turnOff()} disabled={runner.busy !== null}>Turn off</button>
            </div>
          </div>
        </Dialog>
      )}
    </section>
  );
}
