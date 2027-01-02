import type { ReactNode } from "react";
import { DNS_NAMES, type DeployerApi, type DeploymentView, type PlanReview, type TargetOptions } from "../../shared/contract";
import { when } from "./people";
import { ENGINES, MANAGED_DATABASE, MANAGED_STORAGE } from "../../shared/data-services";
import { DATABASE_PRICING, hasSignInChoice, isAnswered, isClosed, liveDomain, sizeText, TARGETS, usd, type ConfigStep, whatOf } from "../steps";
import { MoveNote } from "./data";
import { shortRepository } from "./source";
import { Button, CopyRow, Help, LinkButton, Page, Panel, Progress, useSay, type PageAction, type Runner } from "../ui";

export function Review({ api, runner, view, options, back, onEdit, onPlan, onReplace, onDeploy }: {
  api: DeployerApi; runner: Runner; view: DeploymentView; options: TargetOptions | null; back?: PageAction;
  onEdit: (step: ConfigStep) => void; onPlan: () => void; onReplace: () => void; onDeploy: () => void;
}) {
  const { stage, review, settings } = view;
  const busy = runner.busy !== null;
  if (stage === "planning") {
    return (
      <Page key="planning" title="Checking the plan" lead="The app is working out what to create. Nothing changes yet." error={runner.error}>
        <Progress steps={view.progress} />
      </Page>
    );
  }
  if (stage === "review" && review) {
    return (
      <Page
        key="plan" title="Check the plan" error={runner.error} back={back}
        lead={`This is what the app will do ${view.target === "server" ? "on your server" : `in your ${TARGETS[view.target].account}`} for ${settings.domain}.`}
        primary={{ label: "Deploy", onClick: onDeploy, disabled: busy }}
      >
        <Plan api={api} runner={runner} view={view} review={review} onReplace={onReplace} />
        <Summary view={view} options={options} onEdit={onEdit} disabled={busy} />
        {!view.hasResources && <ChangeLater view={view} />}
      </Page>
    );
  }
  return (
    <Page
      key="summary" title={view.hasResources ? "Change settings" : "Review your choices"} error={runner.error} back={back}
      lead={view.hasResources
        ? "Your changes are saved, but nothing on the server changes until you check the plan and deploy it."
        : "Next, the app checks your account and shows exactly what it will create. You decide after that."}
      primary={{ label: "Check the plan", onClick: onPlan, disabled: busy }}
    >
      <Summary view={view} options={options} onEdit={onEdit} disabled={busy} />
      {!view.hasResources && <ChangeLater view={view} />}
    </Page>
  );
}

function ChangeLater({ view }: { view: DeploymentView }) {
  const cloud = view.target !== "server";
  const { database, storage } = view.about;
  return (
    <Help question="What can I still change after I deploy?">
      <p><b>Any time:</b> the address{cloud && ", the size"} and everything you chose in the sign-in step. You see the plan again before anything changes.</p>
      {(database || storage) && <p><b>With an interruption:</b> where the {[database && "database", storage && "files"].filter(Boolean).join(" and the ")} {storage ? "are" : "is"}. The app moves the data, and the site is offline meanwhile. The step <b>Data</b> says what can move.</p>}
      <p><b>Not any more:</b> where it runs{cloud && ", the region, the disk and the name in your account"}. For those, you set up another server.</p>
    </Help>
  );
}

const WORKOS_LABELS = { redirect: "Redirect address", signOut: "Sign-out redirect", ai: "Resource indicator" };

function WorkosAddresses({ api, runner, workos }: { api: DeployerApi; runner: Runner; workos: NonNullable<PlanReview["workos"]> }) {
  const rows = (addresses: typeof workos.add, copy: boolean) => (
    <dl className="copy-list">
      {addresses.map(({ kind, uri }) => <CopyRow key={kind} api={api} runner={runner} label={WORKOS_LABELS[kind]} value={uri} copy={copy} />)}
    </dl>
  );
  return (
    <>
      {workos.add.length > 0 && (
        <Panel tone="note" title="WorkOS">
          <p>The app adds {workos.add.length === 1 ? "this address" : "these addresses"} to your WorkOS environment. What is there already stays as it is.</p>
          {rows(workos.add, false)}
        </Panel>
      )}
      {workos.byHand.length > 0 && (
        <Panel tone="warn" title="Check WorkOS before you deploy">
          <p>Your API key does not let the app see or add {workos.byHand.length === 1 ? "this address" : "these addresses"}. Make sure the WorkOS dashboard has {workos.byHand.length === 1 ? "it" : "them"}, or sign-in there won't work.</p>
          {rows(workos.byHand, true)}
        </Panel>
      )}
    </>
  );
}

function Plan({ api, runner, view, review, onReplace }: { api: DeployerApi; runner: Runner; view: DeploymentView; review: PlanReview; onReplace: () => void }) {
  const say = useSay();
  const cloud = view.target !== "server";
  const list = (title: string, items: PlanReview["create"]) => items.length > 0 && (
    <section>
      <h2>{title}</h2>
      <ul className="plan-list">
        {items.map((i) => <li key={i.label}><span>{i.label}</span>{i.count > 1 && <span className="count">{i.count}</span>}</li>)}
      </ul>
    </section>
  );
  const { dnsHost, onlyCloudflare } = view.settings;
  const limits = view.canLimitWeb && dnsHost?.proxied && onlyCloudflare;
  const closed = isClosed(view);
  const moves = closed && liveDomain(view) !== view.settings.domain;
  const { database, storage } = view.settings;
  const extra = [database?.kind === "managed" && "the database", database?.kind === "machine" && "the data server", database?.kind === "dynamodb" && "the tables", storage?.kind === "managed" && "the file storage"].filter(Boolean).map((part) => `${part}, `).join("");
  const pricing = view.target === "aws" ? "aws-pricing" as const : view.target === "azure" ? "azure-pricing" as const : view.target === "gcp" ? "gcp-pricing" as const : null;
  return (
    <>
      {review.replacesMachine && (
        <Panel tone="warn" title={cloud ? "The site will be down for a few minutes" : `${whatOf(view).name} will restart`}>
          <p>{cloud
            ? `The app replaces the server with a new one. ${whatOf(view).holds} move to it.`
            : `The site is unavailable for a few minutes. ${whatOf(view).holds} stay.`}</p>
          {view.product === "deployer" && <p>Do this only while the Deployer there is not changing a server.</p>}
        </Panel>
      )}
      {review.resizes && (
        <Panel tone="warn" title="The site will be down for a few minutes">
          <p>The server restarts with its new size. {whatOf(view).holds} stay on it.</p>
          {view.product === "deployer" && <p>Do this only while the Deployer there is not changing a server.</p>}
        </Panel>
      )}
      {review.inPlace && !review.resizes && (
        <Panel tone="note" title="The site stays up">
          <p>
            {whatOf(view).name} keeps running while the server prepares the change. Then the new one takes its place, and whoever opens the site waits for
            some seconds, or longer when the new version has to convert its data. Uploads and live connections break off at that moment.
          </p>
          {cloud && !view.sshOpen && <p>{say("For this, the app turns on remote access for this computer, and turns it off again when the site is up.")}</p>}
          {view.product === "deployer" && <p>Do this only while the Deployer there is not changing a server.</p>}
          {cloud && (
            <Help question="When should I replace the server instead?">
              <p>{say("When the app can't reach the server from this computer, when something on the server is broken, or now and then to get a fresh operating system.")} The
                site is then down for a few minutes. {whatOf(view).holds} move to the new server.</p>
              <Button onClick={onReplace} disabled={runner.busy !== null}>Plan a new server</Button>
            </Help>
          )}
        </Panel>
      )}
      {review.source && (
        <Panel tone={review.source.older ? "warn" : "note"} title="The code comes from another place">
          <p>
            Now: {shortRepository(review.source.from.repository)}, branch {review.source.from.branch}, version {review.source.from.commit.slice(0, 7)}.<br />
            Then: <b>{shortRepository(review.source.to.repository)}</b>, branch <b>{review.source.to.branch}</b>, version {review.source.to.commit.slice(0, 7)}. Updates come from there afterwards.
          </p>
          {review.source.older && <p>The new version may lack changes that the server runs now, and may not be able to read its data. Deploy only if you have a backup.</p>}
        </Panel>
      )}
      <div className="plan">
        {list("Will be created", review.create)}
        {list("Will be changed", review.change)}
        {list("Will be removed", review.remove)}
      </div>
      {review.dns && (review.dns.replaces === null ? (
        <Panel tone="note" title="The address record">
          {review.dns.proxyOnly
            ? <p>{review.dns.domain} already leads to your server. The app turns Cloudflare's proxy {review.dns.proxied ? "on" : "off"} for its record.</p>
            : <p>The app writes the address record for {review.dns.domain} at {DNS_NAMES[review.dns.provider]}, so that it leads to your server{review.dns.proxied && " through Cloudflare's proxy"}.</p>}
        </Panel>
      ) : (
        <Panel tone="warn" title={`${review.dns.domain} is in use`}>
          <p>
            It leads to <b>{review.dns.replaces}</b> now. The app changes this record at {DNS_NAMES[review.dns.provider]}, so that it leads to your
            server instead{review.dns.proxied && ", through Cloudflare's proxy"}. Whatever people find at this address today is then gone from it.
          </p>
        </Panel>
      ))}
      {review.project && (
        <Panel tone="note" title="The project">
          <p>{review.project.create
            ? `The app creates the project ${review.project.name} in your ${TARGETS[view.target].account}, and puts the server in it.`
            : `The app puts the server in your project ${review.project.name}.`}</p>
        </Panel>
      )}
      {review.workos && <WorkosAddresses api={api} runner={runner} workos={review.workos} />}
      {limits && (!closed || moves) && (
        <Panel tone="note" title="Only Cloudflare can connect">
          <p>{moves && "The app first opens the firewall to everyone, so that the new address can start working. "}About five minutes after the site first opens through Cloudflare, the app closes the server's firewall to everyone else.{say(" Keep the app open until then.")}</p>
        </Panel>
      )}
      <MoveNote view={view} moves={review.moves} to={view.settings} />
      {view.restoring && (view.restoring.moving ? (
        <Panel tone="note" title="The move goes on">
          <p>The app has the copy from {when(view.restoring.createdAt)}. Once the site is up, it puts the data in the places you see below.</p>
        </Panel>
      ) : (
        <Panel tone="note" title="The data comes from a backup">
          <p>Once the site is up, the app puts the data that {view.restoring.domain} had on {when(view.restoring.createdAt)} on the new server.</p>
        </Panel>
      ))}
      {cloud && (
        <Panel tone="note" title={review.monthlyUsd !== null ? `About ${usd(review.monthlyUsd)} a month for the server` : "This costs money"}>
          <p>
            These are paid resources in your {TARGETS[view.target].account}. {TARGETS[view.target].name} bills you for them until you delete them.
            {review.monthlyUsd !== null && ` This price is for the server only: the data disk, ${extra}taxes and extra traffic are not included.`}
          </p>
          {database?.kind === "managed" && <LinkButton api={api} link={DATABASE_PRICING[view.target]!} runner={runner}>See the prices of databases</LinkButton>}
          {review.monthlyUsd === null && pricing && <LinkButton api={api} link={pricing} runner={runner}>See the prices</LinkButton>}
        </Panel>
      )}
    </>
  );
}

function Summary({ view, options, onEdit, disabled }: {
  view: DeploymentView; options: TargetOptions | null; onEdit: (step: ConfigStep) => void; disabled: boolean;
}) {
  const { settings: s, target } = view;
  const label = (choices: TargetOptions["regions"] | undefined, value: string) => choices?.find((c) => c.value === value)?.label ?? value;
  const size = options?.sizes.find((c) => c.value === s.size);
  const row = (name: string, step: ConfigStep, value: ReactNode, editable = true) => (
    <div className="summary-row">
      <dt>{name}</dt>
      <dd>{value}</dd>
      {editable && <Button kind="link" label={`Edit ${name.toLowerCase()}`} onClick={() => onEdit(step)} disabled={disabled}>Edit</Button>}
    </div>
  );
  return (
    <section>
      <h2>Your choices</h2>
      <dl className="summary">
        {row("Where", "where", TARGETS[target].name, !view.hasResources)}
        {s.image.kind === "release" && row("Repository and branch", "where", <>{shortRepository(view.repository)}<br /><span className="muted">Branch {view.branch}{view.ownSource && ", for this server only"}</span></>, !view.hasResources)}
        {row(target === "server" ? "Server" : "Account", "connect", view.credentials === "missing" ? "Not connected" : view.accountLabel ?? "Connected")}
        {row("Address", "address", <>{s.domain}<br /><span className="muted">{s.dnsHost ? `The app writes the address record at ${DNS_NAMES[s.dnsHost.provider]}${s.dnsHost.provider !== "cloudflare" ? "" : s.dnsHost.proxied ? `, with the proxy on${view.canLimitWeb && s.onlyCloudflare ? ", and only Cloudflare can connect" : ""}` : ", with the proxy off"}` : s.dnsZone ? "The app creates the address record" : "You add the address record"}</span></>)}
        {target !== "server" && row("Server", "server", (
          <>
            {size ? sizeText(size) : s.size}, {s.diskGb} GB disk<br />
            <span className="muted">{label(options?.regions, s.region)}{s.zone && `, ${s.zone}`}, named {s.name}</span>
          </>
        ))}
        {view.canSetProject && row("Project", "server", s.project?.name ?? (target === "aws" ? "None" : view.hasResources ? "Left where it is" : "Your default project"))}
        {view.about.database && row("Database", "data", s.database === null ? "On the server" : s.database.kind === "managed" ? <>{MANAGED_DATABASE[target]}<br /><span className="muted">{s.database.size}</span></>
          : s.database.kind === "machine" ? <>{ENGINES[s.database.engine].name} on a server of its own<br /><span className="muted">{s.database.size}, {s.database.diskGb} GB disk</span></>
          : s.database.kind === "dynamodb" ? "Amazon DynamoDB"
          : s.database.kind === "shared" ? <>{ENGINES[s.database.engine].name}<br /><span className="muted">On the data server of {view.dataServer}</span></>
          : <>Your own {ENGINES[s.database.engine].name}<br /><span className="muted">{s.database.name} at {s.database.host}</span></>)}
        {view.about.storage && row("Files", "data", s.storage === null ? "On the server" : s.storage.kind === "managed" ? MANAGED_STORAGE[target]
          : <>Your own storage<br /><span className="muted">{s.storage.bucket} at {s.storage.endpoint}</span></>)}
        {view.product === "deployer" && row("Opens from", "signin", s.allowedNetworks.length > 0 ? s.allowedNetworks.join(", ") : "Any network")}
        {view.about.questions.map((q) => (
          <div className="summary-row" key={q.id}>
            <dt>{q.label}</dt>
            <dd>{!isAnswered(view, q) ? "Not answered" : q.type === "password" ? "Saved" : s.answers[q.id]}</dd>
            <Button kind="link" label={`Edit ${q.label.toLowerCase()}`} onClick={() => onEdit("signin")} disabled={disabled}>Edit</Button>
          </div>
        ))}
        {(hasSignInChoice(view.about) || view.about.questions.length === 0) && row("Sign-in", "signin", (
          <>
            {s.signIn.kind === "oidc" ? `Single sign-on (${s.signIn.name})` : s.signIn.kind === "workos" ? (s.signIn.name === "WorkOS" ? "WorkOS" : `WorkOS (${s.signIn.name})`) : "Email and password"}
            {s.image.kind === "custom" && <><br /><span className="muted">Custom image: {s.image.image}</span></>}
          </>
        ))}
        {view.about.email && row("Email", "signin", s.email ? <>{s.email.kind === "ses" ? "Amazon SES" : s.email.host}<br /><span className="muted">From {s.email.from}</span></> : "None")}
      </dl>
    </section>
  );
}
