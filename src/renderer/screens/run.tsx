// The screens of a deployment that is under way, finished or in trouble.
import { useMemo, useState } from "react";
import { DNS_NAMES, type AppInfo, type DeployerApi, type DeploymentView, type Finishing, type SourceView, type UserError, type WebLimitState } from "../../shared/contract";
import { hasSignInChoice, isClosed, isDeleted, liveDomain, offMonthlyUsd, TARGETS, usd, whatOf } from "../steps";
import { Button, CopyRow, Dialog, ErrorPanel, Page, Panel, Progress, StateMark, StepLogs, TextField, useSay, type PageAction, type Runner } from "../ui";
import { AutoUpdatesSection } from "./auto-updates";
import { useBackups } from "./backups";
import { DnsConnect } from "./dns";
import { when, type ServerSession } from "./people";
import { CheckForUpdates, LastCheck, shortRepository } from "./source";
import { KeyDue } from "./move";
import { EnvironmentField } from "./start";

interface Props {
  api: DeployerApi;
  runner: Runner;
  view: DeploymentView;
}

export function Deploying({ runner, view }: Props) {
  const say = useSay();
  // On a server the user has, the installation itself is one of these steps.
  const long = view.target === "server";
  const { turning } = view;
  if (turning === "backup") {
    return (
      <Page title={`Backing up ${liveDomain(view)}`} error={runner.error} lead={say("The site is offline until its data is copied. Keep this app open until it is done.")}>
        <Progress steps={view.progress} activeHint="In progress. This takes longer the more data there is." />
      </Page>
    );
  }
  const keep = "You can keep using your computer, but keep this app open until it is done.";
  if (turning) {
    return (
      <Page
        title={turning === "off" ? "Turning off" : "Turning on"} error={runner.error}
        lead={say(`${turning === "on" && view.settings.database?.kind === "managed" ? "Starting the database can take 15 minutes or more." : "This takes a few minutes."} ${keep}`)}
      >
        <Progress steps={view.progress} />
      </Page>
    );
  }
  return (
    <Page
      title={runner.busy === "key" ? "Giving the server a new key" : runner.busy === "ssh" ? "Changing remote access" : runner.busy === "limit" ? "Opening the firewall" : "Deploying"} error={runner.error}
      lead={say(`${long ? `Installing ${whatOf(view).name} can take up to 15 minutes.` : "This takes a few minutes."} ${keep}`)}
    >
      <Progress steps={view.progress} activeHint={long ? "In progress. This can take up to 15 minutes." : undefined} />
    </Page>
  );
}

export function Removing({ runner, view }: Props) {
  const say = useSay();
  return (
    <Page title={`Deleting ${view.settings.domain}`} error={runner.error} lead={say("This takes a few minutes. Keep this app open until it is done.")}>
      <Progress steps={view.progress} />
    </Page>
  );
}

// --- Finishing -------------------------------------------------------------

/** What to type when the provider's form already adds the zone. True whatever the zone is. */
function shortNames(domain: string): { page: string; name: string }[] {
  const dot = domain.indexOf(".");
  const parent = domain.slice(dot + 1);
  const whole = { page: domain, name: "@" };
  return parent.includes(".") ? [{ page: parent, name: domain.slice(0, dot) }, whole] : [whole];
}

function Dns({ api, runner, view, info, finishing }: Props & { info: AppInfo | null; finishing: Finishing }) {
  const domain = liveDomain(view);
  const { dns, publicIp } = finishing;
  const { host } = dns;
  const [attempt, setAttempt] = useState(0);
  const problem = dns.state === "resolved" ? null : dns.problem;
  const mark = dns.state === "resolved" ? "done" : (dns.state === "wrong" && !dns.automatic) || problem ? "failed" : "active";
  const written = dns.automatic && !problem;
  const title = problem ? "The app could not write the address record" : {
    waiting: dns.automatic ? "Waiting for the address to work" : "Add this record for your domain",
    proxied: "Waiting for the site to open through Cloudflare",
    resolved: "The address points at your server",
    wrong: written ? "Waiting for the new address to take over" : "The address points somewhere else",
  }[dns.state];
  return (
    <section className="panel task">
      <h2><StateMark state={mark} /> {title}</h2>
      {dns.state === "resolved" && <p>{domain} leads to your server at {publicIp}.</p>}
      {problem && (
        <>
          <p><b>{problem.title}</b> {problem.hint}</p>
          {problem.detail && <details><summary>Show details</summary><pre tabIndex={0}>{problem.detail}</pre></details>}
          <Button onClick={() => { setAttempt(attempt + 1); void runner.call("dns-write", () => api.updateDns(view.id)); }} disabled={runner.busy !== null}>Write the record again</Button>
          {host && <DnsConnect api={api} runner={runner} view={view} info={info} provider={host.provider} attempt={attempt} />}
          <p>You can also add it yourself where you manage your domain. The app notices by itself.</p>
        </>
      )}
      {dns.state === "proxied" && (
        <p>
          {domain} goes through Cloudflare's proxy. It opens once the server is ready, if two things are right in Cloudflare: under SSL/TLS, the
          encryption mode is <b>Full (strict)</b>, and the record for {domain} has the value <b>{publicIp}</b>. If it has not opened 15 minutes after
          {" "}{whatOf(view).name} is installed, turn the proxy off for this record, and turn it back on when the site is up.
        </p>
      )}
      {dns.state === "wrong" && written && (
        <p>
          The app has written the record. {domain} still leads to <b>{dns.found.join(", ")}</b>, because an old answer can stay in use for a while,
          sometimes for hours. If it does not change, compare the record with these values.
        </p>
      )}
      {dns.state === "wrong" && !written && (
        <p className="found">
          {domain} leads to <b>{dns.found.join(", ") || "another address"}</b>, not to <b>{publicIp}</b>. Change
          the record so that it has only the value below. Cloudflare's proxy can stay on. Another company's proxy has to be off.
        </p>
      )}
      {dns.state === "waiting" && !problem && (dns.automatic
        ? (
          <p>
            The app sees to the address record. It usually works within a few minutes.
            {host && ` If it takes more than an hour, check that ${host.zone.name} uses the name servers of ${DNS_NAMES[host.provider]}.`}
          </p>
        )
        : <p>Open the DNS settings where you manage your domain, and add a record with these values. The app notices by itself, usually within a few minutes, but it can take up to an hour or more.</p>)}
      {(problem || (dns.state !== "resolved" && dns.state !== "proxied" && (!dns.automatic || dns.state === "wrong"))) && (
        <>
          <dl className="copy-list">
            <CopyRow api={api} runner={runner} label="Type" value="A" copy={false} />
            <CopyRow api={api} runner={runner} label="Name" value={domain} />
            <CopyRow api={api} runner={runner} label="Value" value={publicIp} />
          </dl>
          <div className="hint">
            <p>Some providers add the domain to the name for you. There, enter a shorter name:</p>
            <ul>
              {shortNames(domain).map(({ page, name }) => (
                <li key={page}>if you are on the settings page for {page}, enter <b className="code-inline">{name}</b></li>
              ))}
            </ul>
            <p>At Cloudflare, you can turn the proxy on for this record. Then also set the SSL/TLS encryption mode to Full (strict).</p>
          </div>
        </>
      )}
      <StepLogs label="Address" lines={dns.log} state={mark} />
    </section>
  );
}

function FinishingTasks(props: Props & { info: AppInfo | null; finishing: Finishing }) {
  const { view, finishing: { install, site, restore } } = props;
  const { name } = whatOf(view);
  const installLog = useMemo(() => install.lines.map((text) => ({ text })), [install.lines]);
  return (
    <>
      <Dns {...props} />
      <section className="panel task">
        <h2><StateMark state={install.state} /> {view.updating ? "Update" : "Install"} {name}</h2>
        {install.state === "active" && (view.updating
          ? <p>The server prepares the change while {name} keeps running. This can take up to 15 minutes. Then the new one takes its place.</p>
          : <p>The server is installing {name}. This can take up to 15 minutes.</p>)}
        {install.state === "failed" && (
          <p>
            The installation stopped.{install.lines.length > 0 && " The logs show where."}
            {view.stage === "failed" && " When you try again, the app runs the installation again."}
          </p>
        )}
        <StepLogs label={`Install ${name}`} lines={installLog} state={install.state} />
      </section>
      <section className="panel task">
        <h2><StateMark state={site.state} /> Open the site securely</h2>
        <p>{site.state === "done"
          ? `https://${liveDomain(props.view)} is up.`
          : `Once the address works and ${name} is installed, the server gets a security certificate by itself.`}</p>
        <StepLogs label="Open the site securely" lines={site.log} state={site.state} />
      </section>
      {restore && (
        <section className="panel task">
          <h2><StateMark state={restore.state} /> Put the data back</h2>
          <p>{restore.state === "done" ? `The data is in its place. ${name} starts with it now.`
            : restore.state === "failed" ? "The data is not on the server yet. When you try again, the app sends it again from the start."
            : restore.state === "active" ? "The app is sending the data to the server. This takes longer the more data there is. The site is offline meanwhile."
            : `Once the site is up, the app puts the data ${view.restoring?.moving ? "in its new place" : "from the backup on the server"}. Until then ${name} is empty, so don't use it yet.`}</p>
          <StepLogs label="Put the data back" lines={restore.log} state={restore.state} />
        </section>
      )}
    </>
  );
}

/** The steps of the work that failed, for their logs. Gone after the app was closed. */
const LastSteps = ({ view }: { view: DeploymentView }) => (view.finishing || view.progress.length === 0 ? null : (
  <section aria-label="What the app did"><Progress steps={view.progress} /></section>
));

const leftovers = (view: DeploymentView) => view.target === "server"
  ? "Parts of the installation may already be on your server. If you don't want to continue, delete the deployment."
  : `Parts of the deployment may already exist in your ${TARGETS[view.target].account} and cost money. If you don't want to continue, delete it.`;

/** Saved edits the server does not have yet. */
const Undeployed = ({ runner, onDiscard, label = "Drop the changes" }: { runner: Runner; onDiscard: () => void; label?: string }) => (
  <Panel tone="note" title="Some changes are not deployed">
    <p>These changes have not reached the server. You can drop them and leave it as it is.</p>
    <Button onClick={onDiscard} disabled={runner.busy !== null}>{label}</Button>
  </Panel>
);

export function Finish(props: Props & { info: AppInfo | null; onChange: () => void; onDelete: () => void; onTurnOff: () => void; onDiscard: () => void; onAbandon: () => void }) {
  const { api, runner, view, onChange, onDelete, onTurnOff, onDiscard, onAbandon } = props;
  const { finishing } = view;
  const { ownerLink } = view.about;
  const say = useSay();
  // With the data of a backup comes its owner.
  const restoring = view.restoring !== null || Boolean(finishing?.restore);
  const up = !restoring && finishing?.site.state === "done" && (finishing.setupLinkReady || !ownerLink);
  return (
    <Page
      title={view.updating ? `Updating ${whatOf(view).name}` : "Finish setting up"} error={runner.error ?? view.problem}
      lead={finishing && finishing.dns.state === "proxied" && !finishing.dns.problem
        ? "Check two settings in Cloudflare. The rest happens by itself."
        : !finishing || finishing.dns.state === "resolved" || (finishing.dns.automatic && !finishing.dns.problem)
        ? view.updating ? say("Nothing to do for now. Keep this app open until it is done.") : "Nothing to do for now. The app checks each part and tells you when it is ready."
        : "One part needs you: the address record. The rest happens by itself."}
      back={{ label: "Change settings", onClick: onChange, disabled: runner.busy !== null }}
      primary={{
        label: ownerLink && !restoring ? "Create your owner account" : `Open ${whatOf(view).name}`, disabled: !up || runner.busy !== null,
        onClick: () => void (ownerLink ? runner.call("setup", () => api.openSetupLink(view.id)) : runner.call("open", () => api.openSite(view.id))),
      }}
    >
      {view.canDiscard && <Undeployed runner={runner} onDiscard={onDiscard} />}
      {finishing ? <FinishingTasks {...props} finishing={finishing} /> : <p className="muted">Checking the server…</p>}
      <ServerGone runner={runner} view={view} onAbandon={onAbandon} />
      {!up && ownerLink && !restoring && <p className="muted">If you don't have an owner account yet, you can create it when all three are done.</p>}
      <details>
        <summary>I want to stop</summary>
        <p>{leftovers(view)}</p>
        <div className="button-stack">
          {view.canTurnOff && <Button onClick={onTurnOff} disabled={runner.busy !== null}>Turn off…</Button>}
          <Button kind="danger" onClick={onDelete} disabled={runner.busy !== null}>Delete…</Button>
        </div>
      </details>
    </Page>
  );
}

// --- Failed ----------------------------------------------------------------

const UNKNOWN: UserError = { title: "Something stopped the last step.", hint: "Try again. If it stops at the same place, change the settings." };

export function Failed(props: Props & {
  onRetry: () => void; onReplace: () => void; onChange: () => void; onDelete: () => void; onTurnOff: () => void; onAllow: () => void; onOpen: () => void; onDiscard: () => void; onConnect: () => void;
  onAbandon: () => void; info: AppInfo | null;
}) {
  const { api, runner, view, onRetry, onReplace, onChange, onDelete, onTurnOff, onAllow, onOpen, onDiscard, onConnect, onAbandon } = props;
  const busy = runner.busy !== null;
  const say = useSay();
  if (view.removalFailed) return <RemovalFailed {...props} />;
  if (isDeleted(view)) return <DnsLeft {...props} />;
  return (
    <Page
      title={view.finishing?.restore?.state === "failed" ? "The data is not back yet" : view.updating && view.finishing ? "The update did not finish" : view.finishing ? "The site is not up yet" : view.hasResources ? "The last step did not finish" : "The plan could not be checked"}
      error={runner.error ?? view.problem}
      back={{ label: "Change settings", onClick: onChange, disabled: busy }}
      primary={{ label: "Try again", onClick: onRetry, disabled: busy }}
    >
      <ErrorPanel error={view.error ?? UNKNOWN} />
      <LastSteps view={view} />
      {view.finishing && <FinishingTasks {...props} finishing={view.finishing} />}
      {view.finishing && view.target !== "server" && (
        <Panel title="If the app can't reach the server">
          <p>{say("Your internet address may have changed, for example because you moved to another network. The server only lets the app in from the address it knows.")}</p>
          <Button onClick={onAllow} disabled={busy}>{say("Allow this computer")}</Button>
        </Panel>
      )}
      {view.updating && (
        <Panel title="If trying again does not help">
          <p>Let the app replace the server with a new one. {whatOf(view).holds} move to it. The site is down for a few minutes meanwhile. You see the plan first.</p>
          <Button onClick={onReplace} disabled={busy}>Plan a new server</Button>
        </Panel>
      )}
      {view.finishing && isClosed(view) && (
        <Panel title="If the site no longer goes through Cloudflare">
          <p>The server lets only Cloudflare connect. If you turned the proxy off in Cloudflare, nobody can open the site until you let everyone connect.</p>
          <Button onClick={onOpen} disabled={busy}>Open to everyone</Button>
        </Panel>
      )}
      {view.hasResources && view.canDiscard && (
        <Undeployed runner={runner} onDiscard={onDiscard} label={view.finishing ? undefined : "Go back to the running server"} />
      )}
      <ServerGone runner={runner} view={view} onAbandon={onAbandon} />
      {view.hasResources ? (
        <Panel title="If you want to stop">
          <p>{leftovers(view)}</p>
          <div className="button-stack">
            {view.canTurnOff && <Button onClick={onTurnOff} disabled={busy}>Turn off…</Button>}
            <Button kind="danger" onClick={onDelete} disabled={busy}>Delete…</Button>
          </div>
        </Panel>
      ) : (
        <Panel title="If you want to stop">
          <p>Nothing was created, so you can simply remove this deployment from the list.</p>
          <Button onClick={() => void runner.call("forget", () => api.forget(view.id))} disabled={busy}>Remove from list</Button>
        </Panel>
      )}
    </Page>
  );
}

const providersOf = (view: DeploymentView) => [...new Set(view.dnsLeft.map((left) => left.provider))];

/** The site has a new name, and the record of the old one is still there. */
function OldRecords({ api, runner, view, info }: Props & { info: AppInfo | null }) {
  const [attempt, setAttempt] = useState(0);
  if (view.dnsLeft.length === 0) return null;
  return (
    <Panel tone="warn" title="An old address still leads to this server">
      <p>The app could not delete the record for {view.dnsLeft.map((left) => `${left.domain} at ${DNS_NAMES[left.provider]}`).join(", ")}.</p>
      <Button onClick={() => { setAttempt(attempt + 1); void runner.call("dns-write", () => api.updateDns(view.id)); }} disabled={runner.busy !== null}>
        Delete the old record
      </Button>
      {providersOf(view).map((provider) => (
        <DnsConnect key={provider} api={api} runner={runner} view={view} info={info} provider={provider} attempt={attempt} />
      ))}
    </Panel>
  );
}

/** Only address records are left of the deployment. */
function DnsLeft({ api, runner, view, info }: Props & { info: AppInfo | null }) {
  const busy = runner.busy !== null;
  const [attempt, setAttempt] = useState(0);
  return (
    <Page
      title="The address record is still there" error={runner.error}
      back={{ label: "Remove from list", onClick: () => void runner.call("forget", () => api.forget(view.id)), disabled: busy }}
      primary={{ label: "Try again", onClick: () => { setAttempt(attempt + 1); void runner.call("dns-write", () => api.updateDns(view.id)); }, disabled: busy }}
    >
      {view.error && !runner.error && <ErrorPanel error={view.error} />}
      <Panel title="Why it matters">
        <p>Your provider can give the old server's address to somebody else. The name would then lead to their server.</p>
      </Panel>
      <Panel title="If the app can't sign in">
        {providersOf(view).map((provider) => (
          <DnsConnect key={provider} api={api} runner={runner} view={view} info={info} provider={provider} attempt={attempt} />
        ))}
      </Panel>
      <Panel title="If you deleted the record yourself">
        <p>Then nothing is left to do, and you can remove the deployment from the list.</p>
      </Panel>
    </Page>
  );
}

/** A delete that stopped part-way. Everything here goes on deleting; nothing leads to a new plan. */
function RemovalFailed({ runner, view, onRetry, onConnect, onAbandon }: Props & { onRetry: () => void; onConnect: () => void; onAbandon: () => void }) {
  const busy = runner.busy !== null;
  const server = view.target === "server";
  return (
    <Page
      title="The deployment is not fully deleted" error={runner.error ?? view.problem}
      back={view.canAbandon ? { label: "Remove from list", onClick: onAbandon, disabled: busy } : undefined}
      primary={{ label: "Try again", onClick: onRetry, disabled: busy }}
    >
      <ErrorPanel error={view.error ?? { title: "Something stopped the delete.", hint: "Try again to delete the rest." }} />
      <LastSteps view={view} />
      {view.canAbandon ? <Panel title="If the server is gone"><p>{goneText(view)}</p></Panel> : (
        <Panel title="What is left">
          <p>Parts of the deployment may still exist in your {TARGETS[view.target].account} and cost money. Trying again deletes the rest.</p>
        </Panel>
      )}
      <Panel title={server ? "If the app can't sign in to the server" : "If the app can't sign in to your account"}>
        <p>Connect again with new sign-in details, then try again.</p>
        <Button onClick={onConnect} disabled={busy}>Connect again</Button>
      </Panel>
    </Page>
  );
}

const goneText = (view: DeploymentView): string => (view.target === "server"
  ? "If you gave up the server, or it can't be reached any more, remove the deployment from the list instead. Nothing on the server is touched."
  : `If you already deleted everything in the console of your ${TARGETS[view.target].account}, remove the deployment from the list instead.`);

/** A delete could not even start, so the deployment is as it was. If its server is gone, only this is left. */
function ServerGone({ runner, view, onAbandon }: Pick<Props, "runner" | "view"> & { onAbandon: () => void }) {
  if (!view.canAbandon) return null;
  return (
    <Panel title="If the server is gone">
      <p>{goneText(view)}</p>
      <Button onClick={onAbandon} disabled={runner.busy !== null}>Remove from list</Button>
    </Panel>
  );
}

export function AbandonDialog({ api, runner, view, onClose }: Props & { onClose: () => void }) {
  return (
    <Dialog title={`Remove ${liveDomain(view)} from the list?`} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); void runner.call("forget", () => api.forget(view.id, true)); }}>
        {view.target === "server" ? (
          <p>Nothing on the server is touched. If the server still runs, everything stays on it, but this app can't change or delete them any more. The key the app added for itself stays there too, and no longer opens anything.</p>
        ) : (
          <p>
            The app found nothing of this deployment in the connected account. Check your provider's console first: anything that is still there keeps
            costing money. After you remove the deployment from the list, the app can't delete anything of it any more.
          </p>
        )}
        {!view.settings.dnsZone && <p>The address record for {liveDomain(view)} stays too. If the server is gone, delete the record where you manage the domain.</p>}
        {runner.error && <ErrorPanel error={runner.error} />}
        <div className="dialog-actions">
          <Button onClick={onClose}>Keep it</Button>
          <button type="submit" className="button danger-solid" disabled={runner.busy !== null}>Remove from list</button>
        </div>
      </form>
    </Dialog>
  );
}

// --- Ready -----------------------------------------------------------------

const BACKUPS = {
  digitalocean: "Nothing is backed up until you arrange it. In DigitalOcean, open Volumes and take a snapshot of the data disk regularly.",
  aws: "Nothing is backed up until you arrange it. In AWS, set up Data Lifecycle Manager to take snapshots of the data disk.",
  azure: "Nothing is backed up until you arrange it. In Azure, set up Azure Backup for the data disk.",
  gcp: "Nothing is backed up until you arrange it. In Google Cloud, attach a snapshot schedule to the data disk.",
};

const REGULARLY = {
  digitalocean: "For regular ones, open Volumes in DigitalOcean and take snapshots of the data disk.",
  aws: "For regular ones, set up Data Lifecycle Manager in AWS to take snapshots of the data disk.",
  azure: "For regular ones, set up Azure Backup for the data disk in Azure.",
  gcp: "For regular ones, attach a snapshot schedule to the data disk in Google Cloud.",
};

const LIMIT_TEXT: Record<WebLimitState, string> = {
  off: "Anyone who knows the server's own address can go around Cloudflare. You can let only Cloudflare connect.",
  unavailable: "Anyone who knows the server's own address can go around Cloudflare. After an update of the server, you can let only Cloudflare connect.",
  waiting: "The app lets only Cloudflare connect once the site has opened through Cloudflare for five minutes. Keep the app open until then. Until it is done, everyone can connect.",
  connect: "The app is to let only Cloudflare connect, but it is not signed in to your account. Until you connect, everyone can reach the server.",
  changing: "The app is changing the firewall and checking that the site still opens. Keep the app open.",
  stuck: "The app could not change the firewall, so everyone can connect.",
  unsure: "The app limited the server to Cloudflare, but has not seen the site open since. If the site does not open, let everyone connect.",
  on: "Only Cloudflare can connect to the server. Before you turn the proxy off in Cloudflare, open the server to everyone here.",
  outdated: "Only Cloudflare can connect to the server, but Cloudflare has added new addresses. Update the list, or some visitors may not reach the site.",
  bypassed: "The address no longer goes through Cloudflare, but the server lets only Cloudflare in, so nobody can open the site. Turn the proxy on again in Cloudflare, or open the server to everyone.",
  opening: "Everyone should be able to connect, but the last change did not finish. Until it does, the server may let only Cloudflare in.",
};
/** What brings the limit on, or up to date. */
const LIMIT_ACTION: Partial<Record<WebLimitState, string>> = {
  off: "Only let Cloudflare connect", connect: "Connect", stuck: "Try again", unsure: "Check now", outdated: "Update the list", bypassed: "Check again",
};

function WebLimit({ runner, view, state, onLimit }: Pick<Props, "runner" | "view"> & { state: WebLimitState; onLimit: (on: boolean) => void }) {
  const busy = runner.busy !== null || state === "changing";
  const action = LIMIT_ACTION[state];
  const say = useSay();
  return (
    <section>
      <div>
        <h2>Who can connect</h2>
        <p role={state === "bypassed" ? "alert" : "status"}>
          {say(LIMIT_TEXT[state])}
          {state === "unavailable" && !view.upgradeAvailable && " The app has no update for this server."}
        </p>
      </div>
      <div className="button-stack">
        {action && <Button onClick={() => onLimit(true)} disabled={busy}>{action}</Button>}
        {state === "waiting" && <Button onClick={() => onLimit(false)} disabled={busy}>Keep it open to everyone</Button>}
        {isClosed(view) && <Button onClick={() => onLimit(false)} disabled={busy}>Open to everyone</Button>}
      </div>
    </section>
  );
}

export function Manage({ api, runner, view, info, source, onSource, onChange, onDelete, onTurnOff, onSsh, onLimit, onUpgrade, onSwitch, onDiscard, onAbandon, staging, onPromote, onMove, onReplaceKey, onBackUp, onBackups, session }: Props & {
  session: ServerSession | undefined;
  onBackUp: () => void; onBackups: () => void; onMove: () => void; onReplaceKey: () => void;
  staging: DeploymentView[]; onPromote: (from: string) => void;
  onChange: () => void; onDelete: () => void; onTurnOff: () => void; onSsh: (open: boolean) => void; onLimit: (on: boolean) => void; onUpgrade: () => void; onSwitch: () => void; onDiscard: () => void;
  onAbandon: () => void; info: AppInfo | null; source: SourceView | null; onSource: (source: SourceView) => void;
}) {
  const say = useSay();
  const { backups } = useBackups(api, runner, view.stage);
  const last = backups?.find((backup) => backup.domain === view.settings.domain && backup.product === view.product);
  const what = whatOf(view);
  const others = staging.filter((v) => v.releaseCommit !== view.releaseCommit);
  // Then the update and what staging runs are the same.
  const staged = others.some((v) => v.releaseCommit === source?.commit);
  // The app refuses anything else while it changes the firewall.
  const busy = runner.busy !== null || view.webLimit === "changing";
  const cloud = view.target !== "server";
  const linkReady = view.finishing?.setupLinkReady === true;
  const open: PageAction = { label: `Open ${what.name}`, onClick: () => void runner.call("open", () => api.openSite(view.id)), disabled: busy };
  const setup: PageAction = {
    label: "Create your owner account", onClick: () => void runner.call("setup", () => api.openSetupLink(view.id)), disabled: busy,
  };
  const canRenew = !cloud || view.sshOpen;
  const bypassed = view.webLimit === "bypassed";
  // Somebody chose another source for the product since, and this server has not been updated.
  const elsewhere = source && (source.repository.toLowerCase() !== view.repository.toLowerCase() || source.branch !== view.branch);
  const limit = view.webLimit && <WebLimit runner={runner} view={view} state={view.webLimit} onLimit={onLimit} />;
  return (
    <Page
      title={bypassed ? "Nobody can open your site" : "Your server is ready"}
      lead={bypassed
        ? <><b>https://{liveDomain(view)}</b> no longer goes through Cloudflare, and the server lets nobody else in.</>
        : <>{what.Name} is running at <b>https://{liveDomain(view)}</b>.</>}
      error={runner.error ?? view.problem} primary={linkReady ? setup : open} back={linkReady ? open : undefined}
    >
      <KeyDue view={view} busy={busy} onReplace={onReplaceKey} />
      <ServerGone runner={runner} view={view} onAbandon={onAbandon} />
      {view.canDiscard && <Undeployed runner={runner} onDiscard={onDiscard} />}
      <OldRecords api={api} runner={runner} view={view} info={info} />
      {others.map((v) => (
        <Panel key={v.id} tone="note" title="Staging runs another version">
          <p>
            Once you have tried it at <b>{liveDomain(v)}</b>, you can bring this server to the same version ({v.releaseCommit.slice(0, 7)}).
            You see the plan before anything changes. Take a backup first.
          </p>
          <Button onClick={() => onPromote(v.id)} disabled={busy}>{others.length > 1 ? `Update to what ${liveDomain(v)} runs` : "Update to what staging runs"}</Button>
        </Panel>
      ))}
      {view.upgradeAvailable && !staged && (
        <Panel tone="note" title="An update is available">
          <p>
            {source && source.repository.toLowerCase() !== view.repository.toLowerCase()
              ? `This server was built from ${shortRepository(view.repository)}. The update brings it to the newest version in ${shortRepository(source.repository)}.`
              : source ? `${shortRepository(source.repository)} has a newer version on the branch ${source.branch}.` : "There is a newer version."}
            {staging.length > 0 && <b> Your staging server has not run it.</b>}
            {" "}You see the plan before anything changes. Take a backup first.
          </p>
          <Button onClick={onUpgrade} disabled={busy}>{staging.length > 0 ? "Update to the newest" : "Update"}</Button>
        </Panel>
      )}
      <div className="manage">
        {bypassed && limit}
        <section>
          <div>
            <h2>Updates</h2>
            {view.settings.image.kind === "custom"
              ? <p>This server runs an image that you chose. To move to another version, change the image in the settings.</p>
              : (
                <LastCheck
                  source={source}
                  found={view.upgradeAvailable ? "There is a newer version." : view.releaseCommit === source?.commit ? `${what.Name} is up to date.` : "No update found."}
                />
              )}
          </div>
          {view.settings.image.kind === "release" && <CheckForUpdates api={api} runner={runner} products={[view.product]} onSource={onSource} disabled={busy} />}
        </section>
        {view.settings.image.kind === "release" && source && (
          <section>
            <div>
              <h2>Repository and branch</h2>
              <p>
                This server runs version {view.releaseCommit.slice(0, 7)} from <b>{shortRepository(view.repository)}</b>, branch <b>{view.branch}</b>.
                {elsewhere ? <> Updates come from {shortRepository(source.repository)}, branch {source.branch}.</>
                  : view.ownSource ? " Its updates come from there too, whatever you choose for other servers." : " Its updates come from there too."}
              </p>
            </div>
            <Button onClick={onSwitch} disabled={busy}>Change repository or branch…</Button>
          </section>
        )}
        {view.product !== "deployer" && (
          <section>
            <EnvironmentField value={view.environment} disabled={busy} onChange={(environment) => void runner.call("label", () => api.setEnvironment(view.id, environment))} />
          </section>
        )}
        {session && view.product !== "deployer" && view.settings.image.kind === "release" && <AutoUpdatesSection api={api} session={session} view={view} disabled={busy} />}
        {view.about.ownerLink && <section>
          <div>
            <h2>Owner account</h2>
            <p>
              {linkReady
                ? "Create it now if you have not yet. The link works once, for 24 hours."
                : "If you have not created it yet, get a new one-time link."}
              {" "}Getting a new link restarts {what.name}, which takes a few seconds.
              {!canRenew && say(" Allow this computer first.")}
            </p>
          </div>
          <Button onClick={() => void runner.call("renew", () => api.renewSetupLink(view.id))} disabled={busy || !canRenew}>
            {runner.busy === "renew" ? "Getting a link…" : "Get a new link"}
          </Button>
        </section>}
        {cloud && (
          <section>
            <div>
              <h2>Remote access</h2>
              <p>{say(view.sshOpen
                ? `${view.about.ownerLink ? "The app uses this only to get setup links. Once you have your owner account" : "The app used this to set up the server. Now that it runs"}, it is safer to turn it off. If your internet address changed, allow this computer again.`
                : `Nobody can sign in to the server itself.${view.about.ownerLink ? " Allow this computer when you need a new setup link." : ""}`)}</p>
            </div>
            <div className="button-stack">
              {view.sshOpen && <Button onClick={() => onSsh(false)} disabled={busy}>Turn off remote access</Button>}
              <Button onClick={() => onSsh(true)} disabled={busy}>{say("Allow this computer")}</Button>
            </div>
          </section>
        )}
        {!bypassed && limit}
        <section>
          <div>
            <h2>Settings</h2>
            <p>Change the address, {[...(cloud ? ["size"] : []), ...(cloud && !view.diskFixed ? ["disk"] : []), ...(view.product === "deployer" ? ["networks"] : [])].map((part) => `${part}, `).join("")}{view.dataMoves && (view.about.database || view.about.storage) && "where the data is, "}or {hasSignInChoice(view.about) ? "sign-in" : "your answers"}. You see the plan before anything changes.</p>
          </div>
          <Button onClick={onChange} disabled={busy}>Change settings</Button>
        </section>
        {view.canTurnOff && (
          <section>
            <div>
              <h2>Turn off</h2>
              <p>Takes the site offline to save money, and keeps {what.kept.charAt(0).toLowerCase() + what.kept.slice(1)}, the address and the settings. You can turn it on again at any time.</p>
            </div>
            <Button onClick={onTurnOff} disabled={busy}>Turn off…</Button>
          </section>
        )}
        {cloud && view.sharesData.length > 0 && (
          <section>
            <div>
              <h2>Turn off</h2>
              <p>This deployment has to stay on, because {view.sharesData.map((u) => u.name).join(", ")} {view.sharesData.length > 1 ? "keep their databases" : "keeps its database"} on its data server.</p>
            </div>
          </section>
        )}
        <section>
          <div>
            <h2>Backups</h2>
            {view.canBackUp && <p>{last ? `The last backup is from ${when(last.createdAt)}.` : "You can copy all of its data into one file now."} You can also delete the deployment after that, to pay nothing for it, and deploy it again from the backup later.</p>}
            {view.settings.database?.kind === "dynamodb" && <p>The app can't make a backup of this deployment, because it can't copy tables from DynamoDB. AWS can bring the tables back as they were at any second of the last 35 days.</p>}
            <p>{view.canBackUp && "No backup is made by itself. "}{view.target === "server" ? `${view.canBackUp ? "For regular ones, include" : "Nothing is backed up until you arrange it. Include"} the folder ${view.about.dataFolder} in your server's backups.` : view.canBackUp ? REGULARLY[view.target] : BACKUPS[view.target]}</p>
          </div>
          {view.canBackUp && (
            <div className="button-stack">
              <Button onClick={onBackUp} disabled={busy}>Back up…</Button>
              {last && <Button kind="link" onClick={onBackups}>Show backups</Button>}
            </div>
          )}
        </section>
        <section>
          <div>
            <h2>This deployment's record</h2>
            <p>{info?.edition === "server"
              ? "This Deployer holds the only record of what it created. Back up its server: without the record, nothing can change or delete this deployment."
              : "This folder holds the only record of what the app created. Keep it, and back it up: without it, the app can't change or delete this deployment."}</p>
          </div>
          {info?.edition !== "server" && <Button onClick={() => runner.quiet(api.revealFolder(view.id))}>Show the folder</Button>}
        </section>
        {info?.edition === "app" && view.product !== "deployer" && (
          <section>
            <div>
              <h2>Move to a web Deployer</h2>
              <p>If you have set up a Deployer server, it can take this deployment over. It is then managed there, and not in this app any more.</p>
            </div>
            <Button onClick={onMove} disabled={busy}>Move…</Button>
          </section>
        )}
        <section>
          <div>
            <h2>Delete</h2>
            <p>{cloud ? `Deletes the server and ${view.product === "draftmesh" ? "its documents" : "everything on it"} for good.` : `Stops ${what.name}. ${what.kept} stay on the server.`}</p>
          </div>
          <Button kind="danger" onClick={onDelete} disabled={busy}>Delete…</Button>
        </section>
      </div>
    </Page>
  );
}

// --- Turned off --------------------------------------------------------------

/** What the provider goes on charging for. */
function StillCosts({ view }: { view: DeploymentView }) {
  const { target, settings: { database, storage } } = view;
  const { name } = TARGETS[target];
  const total = offMonthlyUsd(view);
  const disks = database?.kind === "machine" ? "The data disks" : "The data disk";
  return (
    <ul className="plain-list">
      <li>{disks}, where everything is kept</li>
      <li>{target === "digitalocean" ? "The address, which costs extra while no server uses it"
        : target === "gcp" ? "The address, which costs more while the server is off" : "The address"}</li>
      {database?.kind === "managed" && target === "digitalocean" && <li><b>The managed database, at its full price.</b> DigitalOcean has no way to pause it.</li>}
      {database?.kind === "managed" && (target === "aws" || target === "azure") && <li>The database's storage and backups, but not the database itself</li>}
      {database?.kind === "managed" && target === "gcp" && <li>The database's storage, backups and private address, but not the database itself</li>}
      {database?.kind === "dynamodb" && <li>What is stored in the DynamoDB tables, and their backups</li>}
      {database?.kind === "shared" && <li>The data server of {view.dataServer}, which holds its database and stays on</li>}
      {storage?.kind === "managed" && <li>The files in the storage</li>}
      {total !== null && <li>Together this is about <b>{usd(total)} a month</b>, at the prices {name} had in January 2027</li>}
    </ul>
  );
}

/** Who starts a managed database again by itself after a week. */
const restarts = ({ target, settings: { database } }: DeploymentView): string | null =>
  database?.kind !== "managed" ? null : target === "aws" ? "AWS" : target === "azure" ? "Azure" : null;
const week = (who: string): string =>
  `${who} starts a database again when it has been off for seven days. The app then turns it off again, as long as the app is open and connected to your account.`;

export function TurnOffDialog({ runner, view, onConfirm, onBackUp, onClose }: Props & { onConfirm: () => void; onBackUp: () => void; onClose: () => void }) {
  const what = whatOf(view);
  const say = useSay();
  return (
    <Dialog title={`Turn off ${liveDomain(view)}?`} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); if (runner.busy === null) onConfirm(); }}>
        <p>Nobody can use {what.name} until you turn it on again. {what.holds} are kept.</p>
        {view.target === "digitalocean" && (
          <p>DigitalOcean charges the full price for a server that is only switched off. So the app <b>deletes the server and keeps its disk</b>. Turning it on makes a new server with that disk, which can take 15 minutes.</p>
        )}
        {view.product === "deployer" && <p>The servers that this Deployer set up keep running, but nobody can manage them until it is on again.</p>}
        <p>You still pay for:</p>
        <StillCosts view={view} />
        {restarts(view) && <p>{say(week(restarts(view)!))}</p>}
        {view.canBackUp && view.sharesData.length === 0 && (
          <p>
            <b>To pay nothing at all,</b> keep its data in a backup and delete the rest. Bringing it back then means to deploy it again from the backup.
            <br /><Button kind="link" onClick={onBackUp} disabled={runner.busy !== null}>Back up and delete instead…</Button>
          </p>
        )}
        {runner.error && <ErrorPanel error={runner.error} />}
        <div className="dialog-actions">
          <Button onClick={onClose}>Keep it on</Button>
          <button type="submit" className="button primary" disabled={runner.busy !== null}>Turn off</button>
        </div>
      </form>
    </Dialog>
  );
}

export function Off({ runner, view, onTurnOn, onTurnOff, onChange, onConnect, onDiscard, onDelete, onAbandon }: Props & {
  onTurnOn: () => void; onTurnOff: () => void; onChange: () => void; onConnect: () => void; onDiscard: () => void; onDelete: () => void; onAbandon: () => void;
}) {
  const busy = runner.busy !== null;
  const say = useSay();
  const what = whatOf(view);
  const partly = view.off === "partly";
  const watched = restarts(view);
  return (
    <Page
      title={partly ? "This is only partly turned off" : "Your deployment is turned off"}
      lead={partly
        ? "The last step stopped half-way, so some of it may still run and cost money. Nothing is lost. Go on in either direction."
        : <><b>https://{liveDomain(view)}</b> is offline. {what.holds} are kept.</>}
      error={runner.error ?? view.problem} primary={{ label: "Turn on", onClick: onTurnOn, disabled: busy }}
      back={partly ? { label: "Turn off", onClick: onTurnOff, disabled: busy } : view.rebuilds ? { label: "Change settings", onClick: onChange, disabled: busy } : undefined}
    >
      <ServerGone runner={runner} view={view} onAbandon={onAbandon} />
      {view.canDiscard && <Undeployed runner={runner} onDiscard={onDiscard} />}
      {watched && view.credentials === "missing" && (
        <Panel tone="warn" title="The app is not connected to your account">
          <p>{watched} starts the database again after seven days. Connect, so that the app can turn it off again.</p>
          <Button onClick={onConnect} disabled={busy}>Connect</Button>
        </Panel>
      )}
      <Panel title={partly ? "What you still pay for once it is off" : "What you still pay for"}>
        <StillCosts view={view} />
        {watched && view.credentials !== "missing" && <p>{say(week(watched))}</p>}
        {view.product !== "deployer" && !partly && <p>To pay nothing at all, turn it on, then back it up and delete it. You can deploy it again from the backup.</p>}
      </Panel>
      <div className="manage">
        <section>
          <div>
            <h2>When you turn it on</h2>
            <p>{view.target === "digitalocean"
              ? "The app makes a new server with the disk and the address of the old one, and installs the same version. This can take 15 minutes."
              : watched ? "The database starts first, then the server. This can take 15 minutes or more."
              : "The server starts again as it was. This takes a few minutes."}</p>
          </div>
        </section>
        <section>
          <div>
            <h2>Delete</h2>
            <p>Deletes everything that is kept, for good.</p>
          </div>
          <Button kind="danger" onClick={onDelete} disabled={busy}>Delete…</Button>
        </section>
      </div>
    </Page>
  );
}

export function DeleteDialog({ api, runner, view, onBackUp, onClose }: Props & { onBackUp: () => void; onClose: () => void }) {
  const [typed, setTyped] = useState("");
  const { domain, dnsZone, database, storage } = view.settings;
  const made = [database?.kind === "managed" && "database", database?.kind === "machine" && "data server", database?.kind === "dynamodb" && "tables", storage?.kind === "managed" && "files"].filter(Boolean).join(" and the ");
  const kept = database?.kind === "managed" || database?.kind === "machine";
  const own = [database?.kind === "own" && "database", storage?.kind === "own" && "files"].filter(Boolean).join(" and the ");
  const [here, away] = [true, false].map((at) => view.sharesData.filter((u) => u.here === at).map((u) => u.name)) as [string[], string[]];
  const matches = typed === domain && domain !== "" && here.length === 0;
  const destroy = async () => {
    const result = await runner.call("destroy", () => api.destroy(view.id, typed));
    if (result?.ok) onClose();
  };
  return (
    <Dialog title={`Delete ${domain}?`} onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); if (matches && runner.busy === null) void destroy(); }}>
        {view.target === "server" ? (
          <p>{whatOf(view).Name} is stopped and the site goes offline. {whatOf(view).kept} stay on the server, in the folder {view.about.dataFolder}.</p>
        ) : view.product === "deployer" ? (
          <p><b>The Deployer and its records are lost for good.</b> The servers it set up keep running, but nothing can update or delete them for you any more. Delete those you don't need there first.</p>
        ) : (
          <p><b>The server and {view.product === "draftmesh" ? "every document" : "everything"} on it are lost for good.</b> This can't be undone. Export or back up anything you want to keep first.</p>
        )}
        {view.canBackUp && here.length === 0 && <p><Button kind="link" onClick={onBackUp} disabled={runner.busy !== null}>Back up first, then delete…</Button></p>}
        {made && <p>The app also deletes the <b>{made}</b> that it made in your account, with everything in {storage?.kind === "managed" || database?.kind === "dynamodb" ? "them" : "it"}.</p>}
        {own && <p>The {own} at the place of your own stay{storage?.kind === "own" ? "" : "s"} there, and the app does not touch {storage?.kind === "own" ? "them" : "it"}.</p>}
        {database?.kind === "shared" && <p><b>Its database stays on the data server of {view.dataServer}</b>, until you delete that one. The app doesn't use it again.</p>}
        {here.length > 0 && <Panel tone="note" title="Other products use this data server"><p>{here.join(", ")} {here.length > 1 ? "have their databases" : "has its database"} there. Delete {here.length > 1 ? "them" : "it"} first.</p></Panel>}
        {away.length > 0 && <Panel tone="note" title="Check these first"><p>{away.join(", ")} also had a database on this data server, and {away.length > 1 ? "are" : "is"} managed by another Deployer. If {away.length > 1 ? "they are" : "it is"} still running, {away.length > 1 ? "their" : "its"} data is lost.</p></Panel>}
        {view.target === "aws" && <p>AWS keeps one last snapshot of the data disk{kept && " and of the database"} in your account, and charges for {kept ? "them until you delete them" : "it until you delete it"} there.</p>}
        {view.target === "gcp" && database?.kind === "managed" && <p>Google Cloud keeps one last backup of the database for 30 days, and charges for it.</p>}
        {view.ownsDnsRecord && <p>The app also deletes the address record it made for {liveDomain(view)}.</p>}
        {!dnsZone && !view.ownsDnsRecord && <p>Afterwards, remove the address record for {liveDomain(view)} where you manage the domain.</p>}
        {runner.error && <ErrorPanel error={runner.error} />}
        <TextField label={`Type ${domain} to confirm`} value={typed} onChange={setTyped} autoFocus />
        <div className="dialog-actions">
          <Button onClick={onClose}>Keep it</Button>
          <button type="submit" className="button danger-solid" disabled={!matches || runner.busy !== null}>Delete</button>
        </div>
      </form>
    </Dialog>
  );
}
