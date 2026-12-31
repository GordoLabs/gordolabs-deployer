// Handing a deployment from the app to a Deployer server: both ends of it.
import { useCallback, useEffect, useState } from "react";
import type { DeployerApi, DeploymentView, Result } from "../../shared/contract";
import type { AdminApi, Arrival } from "../../shared/server-contract";
import { liveDomain, TARGETS } from "../steps";
import { Button, CopyRow, Dialog, ErrorPanel, Page, Panel, TextField, useRunner, type Runner } from "../ui";

interface Props {
  api: DeployerApi;
  runner: Runner;
  view: DeploymentView;
}

/** The name of the page on the server, wherever a text sends somebody there. */
export const HERE = "Move a deployment here";
const POLL_MS = 3000;

// --- In the app ---------------------------------------------------------------

export function MoveDialog({ api, runner, view, onClose }: Props & { onClose: () => void }) {
  const [code, setCode] = useState("");
  const ready = code.trim() !== "" && runner.busy === null;
  const move = async () => {
    if ((await runner.call("move", () => api.moveTo(view.id, code)))?.ok) onClose();
  };
  return (
    <Dialog title={`Move ${liveDomain(view)} to a web Deployer?`} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); if (ready) void move(); }}>
        <p>The site keeps running. Once an owner of the web Deployer has accepted it, it is managed there, and this app deletes its keys and records of it.</p>
        <p>Keys for your cloud account and your DNS provider are not sent. You enter them again there.</p>
        <p>In the web Deployer, an owner opens <b>{HERE}</b> and creates a code. Paste it here only if you got it there yourself, or from an owner you trust: whoever made the code gets the server.</p>
        <TextField label="Move code" value={code} onChange={setCode} secret autoFocus autoComplete="off" />
        {runner.error && <ErrorPanel error={runner.error} />}
        <div className="dialog-actions">
          <Button onClick={onClose}>Keep it here</Button>
          <button type="submit" className="button primary" disabled={!ready}>{runner.busy === "move" ? "Sending…" : "Move"}</button>
        </div>
      </form>
    </Dialog>
  );
}

export function Moved({ api, runner, view }: Props) {
  const [forcing, setForcing] = useState(false);
  const { to, state, silent } = view.move!;
  const domain = liveDomain(view);
  const busy = runner.busy !== null;
  const error = runner.error ?? view.problem;
  if (state === "done") {
    return (
      <Page
        title={`${domain} has moved`} error={error} lead={<>It is managed at <b>{to}</b> now. The app has deleted its keys and can't change it any more.</>}
        primary={{ label: "Remove from list", onClick: () => void runner.call("forget", () => api.forget(view.id)), disabled: busy }}
      >
        <Panel title="What to do there">
          <p>Connect your account and give the server a new key. The web Deployer asks for both. After that, no copy of the old key opens the server, not even one in a backup of the app's folder.</p>
          <dl className="copy-list"><CopyRow api={api} runner={runner} label="Web Deployer" value={to} /></dl>
        </Panel>
        <p className="muted">Removing it from this list does not touch the server.</p>
      </Page>
    );
  }
  return (
    <>
      <Page
        title={state === "waiting" ? "Waiting to be accepted" : "It is not certain yet that it arrived"} error={error}
        lead={state === "waiting"
          ? <>An owner has to accept <b>{domain}</b> in the web Deployer. Until then nobody can change it, and the site keeps running.</>
          : <>The app sent <b>{domain}</b> to the web Deployer, but got no clear answer. It keeps asking, and the site keeps running.</>}
        back={{ label: "Take it back", onClick: () => void runner.call("takeBack", () => api.takeBack(view.id)), disabled: busy }}
        primary={{ label: runner.busy === "check" ? "Checking…" : "Check again", onClick: () => void runner.call("check", () => api.checkMove(view.id)), disabled: busy }}
      >
        <Panel title="What happens next">
          <p>In the web Deployer, an owner opens {HERE} and accepts the deployment. The app notices by itself.</p>
          <dl className="copy-list"><CopyRow api={api} runner={runner} label="Web Deployer" value={to} /></dl>
        </Panel>
        {silent && (
          <Panel tone="warn" title="The web Deployer does not answer">
            <p>If it is only offline, wait until it is back. If it is gone for good, you can manage the deployment here again.</p>
            <Button onClick={() => { runner.setError(null); setForcing(true); }} disabled={busy}>Manage it here again…</Button>
          </Panel>
        )}
      </Page>
      {forcing && (
        <Dialog title={`Manage ${domain} here again?`} onClose={() => setForcing(false)}>
          <form onSubmit={(e) => { e.preventDefault(); void runner.call("takeBack", () => api.takeBack(view.id, true)).then((result) => { if (result?.ok) setForcing(false); }); }}>
            <p>Do this only if the web Deployer is gone for good, or does not have this deployment in its list. If both manage the server, each undoes what the other did, and that can delete the server and what is on it.</p>
            {runner.error && <ErrorPanel error={runner.error} />}
            <div className="dialog-actions">
              <Button onClick={() => setForcing(false)}>Keep waiting</Button>
              <button type="submit" className="button danger-solid" disabled={busy}>Manage it here</button>
            </div>
          </form>
        </Dialog>
      )}
    </>
  );
}

// --- On the server --------------------------------------------------------------

/** What is left to do after a move. */
export function KeyDue({ view, busy, onReplace }: { view: DeploymentView; busy: boolean; onReplace: () => void }) {
  if (!view.keyDue) return null;
  const cloud = view.target !== "server";
  return (
    <Panel tone="warn" title="Finish the move: give the server a new key">
      <p>
        This deployment came from the app on somebody's computer, and the key that the app signs in to the server with still works. The Deployer now makes a new key, takes the
        old one off the server{cloud ? ", and turns remote access off" : ""}. The site keeps running.
      </p>
      {cloud && view.credentials === "missing" && <p>Your cloud keys did not come along, so you connect to your {TARGETS[view.target].account} first.</p>}
      <Button onClick={onReplace} disabled={busy}>{cloud && view.credentials === "missing" ? "Connect" : "Replace the key"}</Button>
    </Panel>
  );
}

export function Arrivals({ api, admin, onBack, onOpen }: { api: DeployerApi; admin: AdminApi; onBack: () => void; onOpen: (id: string) => void }) {
  const runner = useRunner();
  const { quiet } = runner;
  const [waiting, setWaiting] = useState<Arrival[] | null>(null);
  const [code, setCode] = useState<{ code: string; until: string } | null>(null);
  const [accepting, setAccepting] = useState<Arrival | null>(null);
  const load = useCallback(async () => {
    const result = await admin.arrivals();
    if (result.ok) setWaiting(result.value);
  }, [admin]);
  useEffect(() => {
    quiet(load());
    // One that fails is followed by the next.
    const timer = setInterval(() => void load().catch(() => undefined), POLL_MS);
    return () => clearInterval(timer);
  }, [load, quiet]);
  const busy = runner.busy !== null;
  const act = async <T,>(name: string, work: () => Promise<Result<T>>): Promise<T | undefined> => {
    const result = await runner.call(name, work);
    quiet(load());
    return result?.ok ? result.value : undefined;
  };
  const accept = async (arrival: Arrival) => {
    const taken = await act("accept", () => admin.acceptMove(arrival.id));
    if (taken) onOpen(taken.deployment);
  };
  return (
    <>
      <Page
        title={HERE} error={runner.error} back={{ label: "Back", onClick: onBack }}
        lead="Take over a deployment that the app on somebody's computer manages. One Deployer at a time has it: from then on it is managed here."
      >
        {waiting && waiting.length > 0 && (
          <section>
            <h2>Waiting for you</h2>
            <ul className="deployments">
              {waiting.map((arrival) => (
                <li key={arrival.id} className="panel">
                  <div>
                    <h2>{arrival.domain}</h2>
                    <p className="muted">{arrival.product}, {TARGETS[arrival.target].name}, server {arrival.address}</p>
                  </div>
                  <div className="button-stack">
                    <Button label={`Accept ${arrival.domain}`} onClick={() => { runner.setError(null); setAccepting(arrival); }} disabled={busy}>Accept…</Button>
                    <Button label={`Refuse ${arrival.domain}`} onClick={() => void act("refuse", () => admin.refuseMove(arrival.id))} disabled={busy}>Refuse</Button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}
        <Panel title="Create a move code">
          <p>In the app, open the deployment, choose <b>Move to a web Deployer</b>, and paste the code. What the app then sends is encrypted so that only this server can read it, and nothing happens here until you accept it.</p>
          <Button onClick={() => void act("code", () => admin.makeMoveCode()).then((made) => made && setCode(made))} disabled={busy}>{code ? "Create another code" : "Create a code"}</Button>
          {code && (
            <>
              <p role="status">This code works for one deployment, until {new Date(code.until).toLocaleTimeString(undefined, { timeStyle: "short" })}, and is not shown again.</p>
              <dl className="copy-list"><CopyRow api={api} runner={runner} label="Code" value={code.code} /></dl>
            </>
          )}
        </Panel>
        <Panel title="Before you move one">
          <ul className="plain-list">
            <li>Update both the app and this Deployer to the newest version.</li>
            <li>If the deployment runs a product that you added yourself, add its repository here first, under Products.</li>
            <li>Have the keys for its cloud account and DNS provider ready. They don't come along.</li>
          </ul>
        </Panel>
      </Page>
      {accepting && (
        <Dialog title={`Manage ${accepting.domain} here?`} onClose={() => setAccepting(null)}>
          <form onSubmit={(e) => { e.preventDefault(); void accept(accepting); }}>
            <p>Accept it only if you know who sent it. Every administrator of this Deployer can then change and delete the server, and the app it comes from no longer can.</p>
            {runner.error && <ErrorPanel error={runner.error} />}
            <div className="dialog-actions">
              <Button onClick={() => setAccepting(null)}>Not now</Button>
              <button type="submit" className="button primary" disabled={busy}>Accept</button>
            </div>
          </form>
        </Dialog>
      )}
    </>
  );
}
