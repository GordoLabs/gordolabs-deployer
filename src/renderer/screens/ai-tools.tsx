// Only on a Deployer server: whether AI tools may work here, and which ones do.
import { useCallback, useEffect, useState } from "react";
import type { DeployerApi } from "../../shared/contract";
import type { AiTools, ConnectedApp } from "../../shared/server-contract";
import { Button, CopyRow, Dialog, ErrorPanel, Help, Page, Panel, useRunner } from "../ui";
import { when, type ServerSession } from "./people";

export function AiToolsPage({ api, session: { admin, me }, onBack }: { api: DeployerApi; session: ServerSession; onBack: () => void }) {
  const owner = me.access === "owner";
  const runner = useRunner();
  const { quiet, setError } = runner;
  const [found, setFound] = useState<AiTools | null>(null);
  const [turningOff, setTurningOff] = useState(false);
  const load = useCallback(() => quiet(admin.aiTools().then((result) => {
    if (result.ok) setFound(result.value);
    else setError(result.error);
  })), [admin, quiet, setError]);
  useEffect(() => { void load(); }, [load]);

  const busy = runner.busy !== null;
  const turn = async (state: "on" | "off") => {
    if (!(await runner.call("turn", () => admin.setAiTools(state)))?.ok) return;
    setTurningOff(false);
    void load();
  };
  const disconnect = async ({ id }: ConnectedApp) => {
    await runner.call("disconnect", () => admin.disconnectApp(id));
    void load();
  };

  return (
    <>
      <Page
        title="AI tools" error={runner.error} back={{ label: "Back", onClick: onBack }}
        lead="Let Claude and other AI tools look at the deployments here, and change them if you allow it."
      >
        {!found ? <p className="loading" role="status">Loading…</p> : !found.on ? (
          <Panel title="AI tools are turned off">
            <p>No tool can connect. {owner ? "After you turn this on, each administrator can connect their own tools and decide what these may do." : "An owner of this Deployer can turn them on."}</p>
            {owner && <Button onClick={() => void turn("on")} disabled={busy}>Turn on AI tools</Button>}
          </Panel>
        ) : (
          <>
            <Panel title="Connect a tool">
              <p>In your AI tool, add a custom connector, also called a remote MCP server, with this address. The tool then opens a page of this Deployer, where you decide what it may do.</p>
              <dl className="copy-list"><CopyRow api={api} runner={runner} label="Address" value={found.address} /></dl>
              {found.networks.length > 0 && (
                <p className="muted">
                  Only {found.networks.join(", ")} can reach this Deployer. A tool on a computer there can connect. A tool that runs at its maker, such as Claude on the web,
                  can't, unless the addresses it connects from are allowed too.
                </p>
              )}
            </Panel>
            <section>
              <h2>{owner ? "Connected tools" : "Your connected tools"}</h2>
              {found.apps.length === 0 ? <p className="muted">No tool is connected.</p> : (
                <ul className="deployments">
                  {found.apps.map((app) => (
                    <li key={app.id} className="panel">
                      <div>
                        <h3>{app.name}</h3>
                        <p>{app.access === "change" ? "Can look and make changes" : "Can only look"}, for {app.person}</p>
                        <p className="muted">
                          {app.host === "localhost" || app.host === "127.0.0.1" || app.host === "[::1]" ? "On their own computer" : `Through ${app.host}`}.{" "}
                          {app.lastUsedAt ? `Last used ${when(app.lastUsedAt)}.` : "Not used yet."} Ends {when(app.endsAt)}.
                        </p>
                      </div>
                      <Button kind="danger" label={`Disconnect ${app.name} of ${app.person}`} onClick={() => void disconnect(app)} disabled={busy}>Disconnect</Button>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            {owner && (
              <Panel title="Turn off AI tools">
                <p>Disconnects every tool right away. Work that is already under way continues.</p>
                <Button kind="danger" onClick={() => { setError(null); setTurningOff(true); }} disabled={busy}>Turn off</Button>
              </Panel>
            )}
          </>
        )}
        <Help question="What can a connected tool do?">
          <p>
            One that may only look sees the deployments, their settings, logs, prices and the activity. One that may make changes can also start deployments, change their
            settings, update and deploy them. It can create servers, which costs money, and replace one, which stops the site for some minutes.
          </p>
        </Help>
        <Help question="What is left to people?">
          <p>
            Deleting a server, deploying a plan that removes something or touches the disk with the data, sign-in settings, allowed networks, remote access, moving deployments,
            products and their sources, and everything about administrators. A tool never sees a password, a cloud key or a setup link.
          </p>
        </Help>
        <Help question="How do I keep this safe?">
          <p>
            Let a tool make changes only if you need it, and read what it wants to do before you agree. Text in a log or a document can try to mislead a tool. What a tool
            sees, such as settings and logs, goes to its maker. Everything it changes is in the activity, with its name. A connection ends after 30 days, when its person loses
            access, and when you disconnect it.
          </p>
        </Help>
      </Page>
      {turningOff && (
        <Dialog title="Turn off AI tools?" onClose={() => setTurningOff(false)}>
          <form onSubmit={(e) => { e.preventDefault(); void turn("off"); }}>
            <p>Every connected tool stops working right away. Turning this on again does not bring the connections back: each person has to connect their tools again.</p>
            {runner.error && <ErrorPanel error={runner.error} />}
            <div className="dialog-actions">
              <Button onClick={() => setTurningOff(false)}>Keep them on</Button>
              <button type="submit" className="button danger-solid" disabled={busy}>Turn off</button>
            </div>
          </form>
        </Dialog>
      )}
    </>
  );
}
