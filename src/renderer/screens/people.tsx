// Only on a Deployer server: who may use it, and what they did.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { DeployerApi } from "../../shared/contract";
import type { Access, Activity, AdminApi, Me, People as PeopleView, Security } from "../../shared/server-contract";
import { UpdateDialog, UpdatesPanel, type UpdatesState } from "./updates";
import { Button, CopyRow, Dialog, ErrorPanel, LinkButton, Page, Panel, TextField, useFocusInvalid, useRunner } from "../ui";

export interface ServerSession {
  admin: AdminApi;
  me: Me;
  signOut(): void;
  /** Loads the pages again, after the server got a new version. */
  reload(): void;
}

/** Shows the app only to those who may deploy. */
export function Gate({ admin, signOut, children }: { admin: AdminApi; signOut: () => void; children: (me: Me) => ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [failed, setFailed] = useState(false);
  const ask = useCallback(() => {
    setFailed(false);
    admin.me().then(setMe, () => setFailed(true));
  }, [admin]);
  useEffect(ask, [ask]);
  if (me && (me.access === "owner" || me.access === "admin")) return children(me);
  return (
    <div className="crash">
      {me ? (
        <>
          <h1>You are waiting for access</h1>
          <p>You are signed in as {me.email ?? me.name}. An owner of this Deployer has to let you in before you can deploy or change servers.</p>
          <Button onClick={() => location.reload()}>Check again</Button> <Button kind="link" onClick={signOut}>Sign out</Button>
        </>
      ) : failed ? (
        <>
          <h1>The Deployer does not answer</h1>
          <p>Check your connection. Work that is under way continues on the server.</p>
          <Button onClick={ask}>Try again</Button>
        </>
      ) : <p role="status">Loading…</p>}
    </div>
  );
}

const ACCESS_TEXT: Record<Access, string> = {
  owner: "Owner: deploys, and decides who else may", admin: "Administrator: deploys", waiting: "Waiting for access", off: "No access",
};

const ACTIONS: Record<string, string> = {
  saveSource: "Changed a product's source", addProduct: "Added a product", removeProduct: "Removed a product", create: "Started a deployment", connect: "Connected an account", connectSaved: "Connected a saved account", googleKey: "Downloaded the public key for Google Cloud", saveSettings: "Saved settings",
  connectDns: "Connected a DNS provider", connectDnsSaved: "Connected a DNS provider with a saved key", documentation: "Made the documentation", connectDraftmesh: "Signed in to the DraftMesh", saveToDraftmesh: "Saved the documentation to DraftMesh", disconnectDraftmesh: "Stopped saving the documentation to DraftMesh", plan: "Checked the plan", apply: "Deployed", discardPlan: "Dropped changes", resume: "Tried again",
  updateDns: "Wrote the address record", openSetupLink: "Opened the setup link", renewSetupLink: "Got a new setup link", setSsh: "Changed remote access",
  setWebLimit: "Changed who can connect", upgrade: "Checked the plan of an update", promote: "Checked the plan of an update to what staging runs", switchSource: "Checked the plan of a change of repository or branch", setEnvironment: "Changed what a server is for", turnOff: "Turned off", turnOn: "Turned on", backUp: "Backed up", saveBackup: "Saved a copy of a backup", addBackup: "Added a backup file", removeBackup: "Deleted a backup", destroy: "Deleted", forget: "Removed from the list",
  signIn: "Signed in", signInRecovery: "Signed in with a recovery code", enterCode: "Right password, wrong code", setUpAuthenticator: "Set up an authenticator",
  changeSignIn: "Changed their own sign-in", resetSignIn: "Reset the sign-in of", finishReset: "Chose a new password", createOwner: "Created the owner account",
  acceptInvite: "Accepted an invitation", directoryAdded: "Gave access to", directoryRemoved: "Took away the access of",
  receiveMove: "Received a deployment that waits for an owner:", cancelMove: "Took back a deployment that was waiting:", makeMoveCode: "Created a move code", acceptMove: "Accepted the deployment", refuseMove: "Refused the deployment", replaceKey: "Gave the server a new key",
  askUpdate: "Asked for an update", autoDeploy: "Deployed an update after its checks passed:", autoPlan: "Left the plan of an update for a person:", autoStop: "Could not update by itself:",
  makeCiKey: "Made a key for updates after the tests pass:", removeCiKey: "Turned off updates after the tests pass:",
  askDeploy: "Asked for a person to deploy", setAiTools: "Turned AI tools", connectApp: "Connected the AI tool", disconnectApp: "Disconnected the AI tool",
  updateDeployer: "Started an update of this Deployer to", invite: "Invited", cancelInvite: "Canceled an invitation", setAccess: "Changed access",
  copyKey: "Showed the key of this Deployer", confirmKey: "Confirmed a recovery copy of the key",
};

/** What an owner can still do to protect this server, the most useful first. */
export function checksOf({ signIn, networks, address, proxyUnknown, keyApart, keyCopied, sessionHours, idleMinutes }: Security, people: Me[]): { title: string; text: string; /** null: only the reader can know. */ done: boolean | null }[] {
  const active = people.filter(({ access }) => access === "owner" || access === "admin");
  const without = active.filter(({ secondStep }) => secondStep === false).map(({ email, name }) => email ?? name);
  const owners = active.filter(({ access }) => access === "owner").length;
  return [
    ...(proxyUnknown ? [{
      done: false, title: "The server does not know its proxy",
      text: "It can't tell visitors apart, so it can't limit networks or slow down people who guess passwords. Set DRAFTMESH_TRUSTED_PROXY to true, and let only your proxy reach the server's port.",
    }] : []),
    networks.length > 0
      ? { done: true, title: "Only certain networks can open it", text: networks.join(", ") }
      : {
        done: false, title: "Anyone can reach the sign-in page",
        text: `Limit it to your office or VPN: change the networks where this server was set up.${address ? ` You are at ${address} now.` : ""}`,
      },
    signIn !== "builtin" ? { done: null, title: "Ask for a second step at your identity provider", text: "This server can't see whether your provider does that. Require it there for this application, best with passkeys or security keys." }
      : without.length > 0 ? { done: false, title: "Some people have no authenticator yet", text: `They set one up at their next sign-in: ${without.join(", ")}.` }
      : { done: true, title: "Everyone signs in with a second step", text: "A password alone lets nobody in." },
    owners > 1
      ? { done: true, title: `There are ${owners} owners`, text: "One can help when another can't sign in. Keep the number small." }
      : { done: false, title: "You are the only owner", text: "Make a second person an owner, so that a lost phone does not lock everybody out." },
    keyApart
      ? { done: true, title: "The key is kept apart from the data", text: "A backup of the data alone reveals neither the saved cloud keys nor the keys to your servers." }
      : { done: false, title: "The key is kept beside the data", text: "Whoever gets a backup can read the saved cloud keys and the keys to your servers. Encrypt backups, or keep the key in your secret store." },
    keyApart ? { done: null, title: "Keep a second copy of the key", text: "This server can't see whether there is one. Without the key, nobody can update or delete your servers from here." }
      : keyCopied ? { done: true, title: "An owner has a recovery copy of the key", text: "Keep it where the owners can find it, and never beside a backup of this server." }
      : { done: false, title: "Nobody has a recovery copy of the key", text: "If this server loses its key, nobody can update or delete your servers from here. Save a copy below." },
    { done: true, title: "Sign-ins end by themselves", text: `After ${idleMinutes} minutes without activity, and after ${sessionHours} hours in any case.` },
  ];
}

export const when = (at: string): string => new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export function People({ api, session, updating: { updates, refresh }, onBack }: { api: DeployerApi; session: ServerSession; updating: UpdatesState; onBack: () => void }) {
  const { admin, me } = session;
  const owner = me.access === "owner";
  const runner = useRunner();
  const { quiet } = runner;
  const [found, setFound] = useState<PeopleView | null>(null);
  const [activity, setActivity] = useState<Activity[] | null>(null);
  const [email, setEmail] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [link, setLink] = useState<{ email: string; link: string } | null>(null);
  const [removing, setRemoving] = useState<Me | null>(null);
  const [resetting, setResetting] = useState<Me | null>(null);
  const [reset, setReset] = useState<{ name: string; link: string } | null>(null);
  const [updatingTo, setUpdatingTo] = useState<string | null>(null);
  const [security, setSecurity] = useState<Security | null>(null);
  const [key, setKey] = useState<string | null>(null);
  const [savedKey, setSavedKey] = useState("");
  useFocusInvalid(errors);
  const load = useCallback(() => {
    if (owner) {
      quiet(admin.people().then(setFound));
      quiet(admin.security().then((result) => { if (result.ok) setSecurity(result.value); }));
    }
    quiet(admin.activity().then(setActivity));
  }, [admin, owner, quiet]);
  useEffect(load, [load]);
  useEffect(() => void refresh(), [refresh]);

  const busy = runner.busy !== null;
  const act = async (name: string, work: () => ReturnType<AdminApi["cancelInvite"]>) => {
    if ((await runner.call(name, work))?.ok) {
      setRemoving(null);
      load();
    }
  };
  const invite = async () => {
    setErrors({});
    const result = await runner.call("invite", () => admin.invite(email), true);
    if (!result) return;
    if (!result.ok) return result.fields && setErrors(result.fields);
    setLink({ email: email.trim(), link: result.value.link });
    setEmail("");
    load();
  };
  const showKey = async () => {
    const result = await runner.call("copyKey", () => admin.copyKey());
    if (result?.ok) setKey(result.value.key);
    load();
  };
  const confirmKey = async () => {
    setErrors({});
    const result = await runner.call("confirmKey", () => admin.confirmKey(savedKey), true);
    if (!result) return;
    if (!result.ok) return result.fields && setErrors(result.fields);
    setKey(null);
    setSavedKey("");
    load();
  };
  const update = async (commit: string) => {
    if (!(await runner.call("update", () => admin.updateDeployer(commit)))?.ok) return;
    setUpdatingTo(null);
    await refresh();
    load();
  };
  const checkUpdates = async () => {
    if ((await runner.call("checkUpdates", () => admin.checkUpdates()))?.ok) await refresh();
  };
  const resetSignIn = async (person: Me) => {
    setReset(null);
    const result = await runner.call("reset", () => admin.resetSignIn(person.id));
    if (!result?.ok) return;
    setResetting(null);
    setReset({ name: person.name, link: result.value.link });
    load();
  };
  return (
    <>
      <Page
        title={owner ? "Administrators" : "Activity"} error={runner.error} back={{ label: "Back", onClick: onBack }}
        lead={owner ? "Administrators can deploy, change and delete every server in this Deployer. Owners also decide who the administrators are." : undefined}
      >
        {owner && found && (
          <ul className="deployments">
            {found.people.map((person) => (
              <li key={person.id} className="panel">
                <div>
                  <h2>{person.name}{person.id === me.id && " (you)"}</h2>
                  {person.email && <p className="muted">{person.email}</p>}
                  <p>{ACCESS_TEXT[person.access]}{person.secondStep === false && person.access !== "off" && ". No authenticator yet"}</p>
                </div>
                {person.id !== me.id && (
                  <div className="button-stack">
                    {person.access !== "admin" && person.access !== "owner" && (
                      <Button label={`Let ${person.name} deploy`} onClick={() => void act("access", () => admin.setAccess(person.id, "admin"))} disabled={busy}>Let them deploy</Button>
                    )}
                    {person.access === "admin" && (
                      <Button label={`Make ${person.name} an owner`} onClick={() => void act("access", () => admin.setAccess(person.id, "owner"))} disabled={busy}>Make owner</Button>
                    )}
                    {person.access === "owner" && (
                      <Button label={`Make ${person.name} an administrator only`} onClick={() => void act("access", () => admin.setAccess(person.id, "admin"))} disabled={busy}>Make administrator only</Button>
                    )}
                    {person.access !== "off" && person.password && (
                      <Button label={`Reset the sign-in of ${person.name}`} onClick={() => { runner.setError(null); setResetting(person); }} disabled={busy}>Reset sign-in</Button>
                    )}
                    {person.access !== "off" && (
                      <Button kind="danger" label={`Take away the access of ${person.name}`} onClick={() => { runner.setError(null); setRemoving(person); }} disabled={busy}>Take away access</Button>
                    )}
                  </div>
                )}
              </li>
            ))}
            {found.invites.map((open) => (
              <li key={open.id} className="panel">
                <div>
                  <h2>{open.email}</h2>
                  <p className="muted">Invited. The link works until {when(open.expiresAt)}.</p>
                </div>
                <Button label={`Cancel the invitation of ${open.email}`} onClick={() => void act("cancel", () => admin.cancelInvite(open.id))} disabled={busy}>Cancel invitation</Button>
              </li>
            ))}
          </ul>
        )}
        {reset && (
          <Panel title={`Send this link to ${reset.name}`}>
            <p role="status">With it they choose a new password. It works once, for 24 hours, and is not shown again. Whoever opens it can sign in as them, so send it in a way only they can read.</p>
            <dl className="copy-list"><CopyRow api={api} runner={runner} label="Link" value={reset.link} /></dl>
          </Panel>
        )}
        {owner && (
          <Panel title="Invite an administrator">
            <TextField label="Email address" type="email" value={email} error={errors.email} onChange={setEmail} />
            <Button onClick={() => void invite()} disabled={busy}>Create an invitation link</Button>
            {link && (
              <>
                <p role="status">Send this link to {link.email}. It works once, for 7 days, and is not shown again.</p>
                <dl className="copy-list"><CopyRow api={api} runner={runner} label="Link" value={link.link} /></dl>
            </>
          )}
        </Panel>
      )}
      {owner && updates !== undefined && (
        <UpdatesPanel updates={updates} runner={runner} onCheck={() => void checkUpdates()} onUpdate={() => { runner.setError(null); setUpdatingTo(updates?.newest ?? null); }} />
      )}
      {owner && security && found && (
        <Panel title="Protect this Deployer">
          <p>Whoever gets in here can change every server it manages.</p>
          <ul className="checks">
            {checksOf(security, found.people).map(({ title, text, done }) => (
              <li key={title}>
                <span className={`badge ${done ? "" : "todo"}`}>{done ? "Done" : done === null ? "Check" : "To do"}</span>
                <div><b>{title}</b><p className="muted">{text}</p></div>
              </li>
            ))}
          </ul>
          <LinkButton api={api} link="deployer-security" runner={runner}>Read what else to do</LinkButton>
        </Panel>
      )}
      {owner && security && !security.keyApart && (
        <Panel title="Recovery copy of the key">
          <p>
            This Deployer encrypts its saved cloud keys and the keys to your servers with a key of its own. If that key is lost, your sites keep running, but nobody can
            update or delete them from here any more. Save a copy in your password manager.
          </p>
          {key === null ? (
            <Button onClick={() => void showKey()} disabled={busy}>{security.keyCopied ? "Show the key again" : "Show the key"}</Button>
          ) : (
            <>
              <p role="status">Whoever has this key and a backup of this server can change every server it manages. Don't send it to anyone.</p>
              <dl className="copy-list"><CopyRow api={api} runner={runner} label="Key" value={key} /></dl>
              <TextField label="Your saved copy" hint="Paste the key from where you saved it." secret autoComplete="off" value={savedKey} error={errors.key} onChange={setSavedKey} />
              <Button onClick={() => void confirmKey()} disabled={busy || savedKey.trim() === ""}>Confirm the copy</Button>{" "}
              <Button kind="link" onClick={() => { setKey(null); setSavedKey(""); setErrors({}); }}>Hide the key</Button>
            </>
          )}
        </Panel>
      )}
      {me.password && (
        <Panel title="Your own sign-in">
          <p>Change your password, or move to a new phone. You need your current password and a code.</p>
          <a className="button plain" href="/auth/password">Change password or authenticator</a>
        </Panel>
      )}
      <section>
        {owner && <h2>Activity</h2>}
        {activity === null ? <p className="muted">Loading…</p> : activity.length === 0 ? <p className="muted">Nothing has been changed yet.</p> : (
          <ul className="activity">
            {activity.map((entry, i) => (
              <li key={`${entry.at}-${i}`}>
                <span><b>{ACTIONS[entry.action] ?? entry.action}</b>{!entry.ok && " (did not work)"}{entry.about && <> {entry.about}</>}</span>
                <span className="muted">{entry.who}{entry.app !== undefined && ` with ${entry.app}`}, {when(entry.at)}{entry.from && `, from ${entry.from}`}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </Page>
    {updatingTo && <UpdateDialog commit={updatingTo} runner={runner} onClose={() => setUpdatingTo(null)} onUpdate={() => void update(updatingTo)} />}
    {resetting && (
      <Dialog title={`Reset the sign-in of ${resetting.name}?`} onClose={() => setResetting(null)}>
        <form onSubmit={(e) => { e.preventDefault(); void resetSignIn(resetting); }}>
          <p>Their password stops working and they are signed out right away. You get a link for them to choose a new password and set up an authenticator again. Make sure that it is really them who asked.</p>
          {runner.error && <ErrorPanel error={runner.error} />}
          <div className="dialog-actions">
            <Button onClick={() => setResetting(null)}>Keep it</Button>
            <button type="submit" className="button danger-solid" disabled={busy}>Reset sign-in</button>
          </div>
        </form>
      </Dialog>
    )}
    {/* Outside the page, which is a form: browsers do not report the submit of a form within a form. */}
    {removing && (
      <Dialog title={`Take away the access of ${removing.name}?`} onClose={() => setRemoving(null)}>
        <form onSubmit={(e) => { e.preventDefault(); void act("access", () => admin.setAccess(removing.id, "off")); }}>
          <p>They are signed out right away. Cloud keys they entered stay in use here until you connect with different ones, so replace those too.</p>
          {runner.error && <ErrorPanel error={runner.error} />}
          <div className="dialog-actions">
            <Button onClick={() => setRemoving(null)}>Keep it</Button>
            <button type="submit" className="button danger-solid" disabled={busy}>Take away access</button>
          </div>
        </form>
      </Dialog>
    )}
    </>
  );
}
