import { useState } from "react";
import { ENVIRONMENT_NAMES, ENVIRONMENTS, type BackupView, type DeployerApi, type DeploymentView, type Environment, type FieldErrors, type ProductId, type ProductInfo, type SourceInput, type SourceView, type TargetId, type Usage } from "../../shared/contract";
import { nameWhat, TARGETS } from "../steps";
import { Button, Help, LinkButton, Page, Panel, RadioCards, SelectField, useFocusInvalid, type PageAction, type Runner } from "../ui";
import { suggestTarget } from "../../shared/suggest";
import { when } from "./people";
import { SuggestionPanel } from "./usage";
import { AddHere, CheckForUpdates, LastCheck, shortRepository, SourceFields, type Offer } from "./source";

/** The way to a Deployer that is not on one person's computer. */
const DeployerOffer = ({ onStart }: { onStart: () => void }) => (
  <Panel title="Working with other administrators?">
    <p>Put this Deployer on a server of its own. Administrators then sign in to it with a browser, cloud keys stay in one place, and you can limit it to your organization's network.</p>
    <Button onClick={onStart}>Set up a Deployer server</Button>
  </Panel>
);

/** `onDeployer`: missing on a Deployer server, which is one already. */
export function Welcome({ api, runner, notice, onStart, onDeployer }: {
  api: DeployerApi; runner: Runner; notice: string | null; onStart: () => void; onDeployer?: () => void;
}) {
  return (
    <Page
      title="Put software on a server of your own"
      lead="The Deployer sets up everything for you. You answer a few questions, check the plan, and it does the rest."
      error={runner.error}
      primary={{ label: "Get started", onClick: onStart }}
    >
      {notice && <Panel tone="note"><p role="status">{notice}</p></Panel>}
      <div className="two-up">
        <section>
          <h2>What you will have</h2>
          <ul className="plain-list">
            <li>A site at your own web address, with a secure connection</li>
            <li>Your data kept on a server that you control</li>
            <li>An owner account to sign in with</li>
          </ul>
        </section>
        <section>
          <h2>What you need</h2>
          <ul className="plain-list">
            <li>A DigitalOcean, AWS, Azure or Google Cloud account, or a Linux server you already have</li>
            <li>A domain name whose settings you can change</li>
            <li>About 20 minutes, mostly waiting</li>
          </ul>
        </section>
      </div>
      <p className="muted">Nothing is created and nothing costs money until you choose Deploy.</p>
      <LinkButton api={api} link="deployment-guide" runner={runner}>Read the deployment guide</LinkButton>
      {onDeployer && <DeployerOffer onStart={onDeployer} />}
    </Page>
  );
}

export function statusOf(view: DeploymentView): { text: string; tone: "good" | "bad" | "busy" | "idle" } {
  switch (view.stage) {
    case "draft": return { text: "Not deployed yet", tone: "idle" };
    case "planning": return { text: "Checking the plan", tone: "busy" };
    case "review": return { text: "Waiting for your review", tone: "idle" };
    case "applying": return { text: view.turning === "off" ? "Turning off" : view.turning === "on" ? "Turning on" : view.turning === "backup" ? "Backing up" : "Deploying", tone: "busy" };
    case "finishing": return { text: "Finishing", tone: "busy" };
    case "ready": return { text: "Ready", tone: "good" };
    case "off": return view.off === "partly" ? { text: "Only partly turned off", tone: "bad" } : { text: "Turned off", tone: "idle" };
    case "failed": return { text: view.removalFailed ? "Not fully deleted" : "Needs attention", tone: "bad" };
    case "removing": return { text: "Deleting", tone: "busy" };
    case "moved": return view.move?.state === "done" ? { text: "Moved to the web Deployer", tone: "idle" } : { text: "Moving to the web Deployer", tone: "busy" };
  }
}

/** Its page offers the update. In every other stage something else comes first. */
const canUpdate = (view: DeploymentView): boolean => view.stage === "ready" && view.upgradeAvailable;

export function Home({ api, runner, views, source, notice, onSource, onOpen, onNew, onDeployer }: {
  api: DeployerApi; runner: Runner; views: DeploymentView[]; source: SourceView | null; notice: string | null; onSource: (source: SourceView) => void;
  onOpen: (id: string) => void; onNew: () => void; onDeployer?: () => void;
}) {
  const updates = views.filter(canUpdate).length;
  return (
    <Page
      title="Your deployments" error={runner.error}
      primary={{ label: "Set up another server", onClick: onNew }}
    >
      {notice && <Panel tone="note"><p role="status">{notice}</p></Panel>}
      <ul className="deployments">
        {views.map((view) => {
          const status = statusOf(view);
          const name = view.settings.domain || "No address yet";
          return (
            <li key={view.id} className="panel">
              <div>
                <h2>{name}{view.environment && <> <span className="badge">{ENVIRONMENT_NAMES[view.environment]}</span></>}</h2>
                <p className="muted">{view.product === "deployer" ? "Deployer server, " : view.product !== "draftmesh" && `${view.about.name}, `}{TARGETS[view.target].name}</p>
                <p className={`status ${status.tone}`}>{status.text}{canUpdate(view) && ", update available"}{view.keyDue && ", key to replace"}</p>
                {view.problem && <p className="deployment-problem"><b>{view.problem.title}</b> {view.problem.hint}</p>}
              </div>
              <div className="deployment-actions">
                {(((view.stage === "draft" || view.stage === "failed") && !view.hasResources) || view.move?.state === "done") && (
                  <Button
                    kind="link" label={`Remove ${name} from the list`} disabled={runner.busy !== null}
                    onClick={() => void runner.call("forget", () => api.forget(view.id))}
                  >
                    Remove from list
                  </Button>
                )}
                <Button onClick={() => onOpen(view.id)} label={`Open ${name}`}>Open</Button>
              </div>
            </li>
          );
        })}
      </ul>
      {views.some((view) => view.hasResources && !view.move) && (
        <Panel title="Updates">
          <LastCheck
            source={source}
            found={updates === 0 ? "No updates found." : `${updates === 1 ? "1 server" : `${updates} servers`} can be updated. Open a server to update it.`}
          />
          <CheckForUpdates api={api} runner={runner} products={views.map((view) => view.product)} onSource={onSource} />
        </Panel>
      )}
      {onDeployer && !views.some((view) => view.product === "deployer") && <DeployerOffer onStart={onDeployer} />}
    </Page>
  );
}

export function ChooseProduct({ runner, offers, onChoose, onAdd, onBack }: {
  runner: Runner; offers: Offer[]; onChoose: (product: ProductId) => void; onAdd: () => void; onBack: () => void;
}) {
  const [product, setProduct] = useState<ProductId>(offers[0]?.id ?? "draftmesh");
  const busy = runner.busy !== null;
  return (
    <Page
      title="What do you want to set up?" error={runner.error} back={{ label: "Back", onClick: onBack, disabled: busy }}
      primary={{ label: runner.busy === `add ${product}` ? "Getting it ready…" : "Continue", onClick: () => onChoose(product), disabled: busy }}
    >
      <RadioCards
        legend="Product" hideLegend value={product} onChange={setProduct}
        choices={offers.map(({ id, name, summary }) => ({ value: id, title: name, text: summary }))}
      />
      <AddHere onAdd={onAdd} disabled={busy} />
    </Page>
  );
}

/** Which of several servers of one product this is. */
export function EnvironmentField({ value, onChange, disabled }: { value: Environment | null; onChange: (value: Environment | null) => void; disabled?: boolean }) {
  return (
    <SelectField
      label="What is it for?" value={value ?? "none"} disabled={disabled} onChange={(chosen) => onChange(chosen === "none" ? null : chosen as Environment)}
      hint="Set up the same product once for each. When you label one Staging and one Production, you can try a version on staging, then update production to exactly that one."
      choices={[{ value: "none", label: "No label" }, ...ENVIRONMENTS.map((id) => ({ value: id, label: ENVIRONMENT_NAMES[id] }))]}
    />
  );
}

/** What the first page of a deployment asks. `source`: "common" follows the product; undefined leaves a choice from before as it is. */
export interface FirstChoices {
  target: TargetId;
  environment: Environment | null;
  source: SourceInput | "common" | undefined;
}

export function Where({ runner, product, initial, environment: before = null, common, own = null, usage = null, onUsage, backup = null, back, onChoose }: {
  runner: Runner; product: ProductInfo; initial: TargetId; environment?: Environment | null; back?: PageAction;
  /** Where the product comes from, and where this deployment does when that was chosen before. */
  common: SourceView | null; own?: SourceView | null;
  /** What the user said about the use of the product, and the way back to those questions. */
  usage?: Usage | null; onUsage?: () => void;
  /** Its settings and its data go there. */
  backup?: BackupView | null;
  /** Resolves with the fields that are wrong. */
  onChoose: (choices: FirstChoices) => Promise<FieldErrors>;
}) {
  const [follows, setFollows] = useState<"common" | "own">(own || (backup && common && !(backup.repository.toLowerCase() === common.repository.toLowerCase() && backup.branch === common.branch)) ? "own" : "common");
  const [repository, setRepository] = useState((backup ?? own ?? common)?.repository ?? "");
  const [branch, setBranch] = useState((backup ?? own ?? common)?.branch ?? "");
  const [token, setToken] = useState<string | undefined>(undefined);
  const [errors, setErrors] = useState<FieldErrors>({});
  useFocusInvalid(errors);
  const name = nameWhat(product).name;
  const [environment, setEnvironment] = useState(before);
  const [target, setTarget] = useState<TargetId>(initial);
  const from = own ?? common;
  // At another place it is another deployment, which does not get the token of this one.
  const known = from && own && target !== initial ? { ...from, token: "none" as const } : from;
  const choose = async () => {
    setErrors({});
    const same = own !== null && target === initial && repository === own.repository && branch === own.branch && token === undefined;
    setErrors(await onChoose({ target, environment, source: follows === "common" ? "common" : same ? undefined : { repository, branch, token } }));
  };
  return (
    <Page
      title={backup ? `Where should ${backup.domain} run now?` : `Where should ${nameWhat(product).name} run?`}
      lead={backup ? `It starts with the settings and the data of the backup from ${when(backup.createdAt)}.` : product.id === "deployer"
        ? "It gets a server of its own, with its own address. It can then deploy to any of these places."
        : "You can't move a deployment later, but you can set up another one."}
      error={runner.error} back={back}
      primary={{ label: runner.busy === "create" || runner.busy === "switch" ? "Getting it ready…" : "Continue", onClick: () => void choose(), disabled: runner.busy !== null }}
    >
      {usage && <SuggestionPanel usage={usage} product={product} target={target} onChange={onUsage} />}
      <RadioCards
        legend={`Where ${nameWhat(product).name} runs`} hideLegend value={target} onChange={setTarget}
        choices={(Object.keys(TARGETS) as TargetId[]).map((id) => ({
          value: id,
          title: TARGETS[id].name,
          text: <>{TARGETS[id].line} <span className="suits">{TARGETS[id].suits}</span></>,
          badge: backup ? (id === backup.target ? "As before" : undefined) : usage ? (id === suggestTarget(usage) ? "Suggested" : undefined) : id === "digitalocean" ? "Simplest" : undefined,
        }))}
      />
      <Help question="Which one should I choose?">
        <p><b>You have none of these yet:</b> DigitalOcean. It has the fewest steps, and its price is the same every month.</p>
        <p><b>Your organization already pays for AWS, Azure or Google Cloud:</b> Use that one. The server then sits beside your other systems, on the same bill.</p>
        <p><b>You already run a Linux server:</b> Use it if the internet can reach it and no other website runs on it. You look after its updates and its firewall yourself.</p>
        <p>In a cloud, the app creates the server, its disk and its firewall for you, and can delete them again.</p>
      </Help>
      {common && (
        <RadioCards
          legend="Repository and branch" dense value={follows} onChange={(next) => { setFollows(next); setErrors({}); }}
          choices={[
            { value: "common", title: `${shortRepository(common.repository)}, branch ${common.branch}`, text: `Where ${name} comes from in this Deployer.` },
            { value: "own", title: "Another repository or branch", text: "Such as your own fork, or a release branch. Only this server uses it, and gets its updates from there." },
          ]}
        />
      )}
      {common && follows === "own" && (
        <SourceFields
          name={name} repository={repository} branch={branch} token={token} source={known} errors={errors}
          onRepository={setRepository} onBranch={setBranch} onToken={setToken}
        />
      )}
      {product.id !== "deployer" && <EnvironmentField value={environment} onChange={setEnvironment} />}
    </Page>
  );
}
