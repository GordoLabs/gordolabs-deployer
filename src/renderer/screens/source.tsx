// What can be deployed, and where new servers and updates of it come from.
import { useState } from "react";
import { OLDER_FIELD, type DeployerApi, type DeploymentView, type FieldErrors, type ListedProduct, type ProductId, type ProductInfo, type Result, type SourceInput, type SourceView, type UserError } from "../../shared/contract";
import { DEPLOYER_BRANCH, DEPLOYER_REPOSITORY, RELEASE_BRANCH, RELEASE_REPOSITORY } from "../../shared/release";
import { whatOf } from "../steps";
import { Button, Checkbox, Dialog, ErrorPanel, Help, Page, Panel, TextField, useFocusInvalid, useRunner, type Runner } from "../ui";

/** What comes with the Deployer has a public repository to go back to. */
const PUBLIC: Readonly<Record<ProductId, { name: string; repository: string; branch: string }>> = {
  draftmesh: { name: "DraftMesh", repository: RELEASE_REPOSITORY, branch: RELEASE_BRANCH },
  deployer: { name: "Deployer", repository: DEPLOYER_REPOSITORY, branch: DEPLOYER_BRANCH },
};

/** "GordoLabs/draftmesh_oss", with the host in front when it is not github.com. */
export const shortRepository = (repository: string): string => repository.replace(/^https:\/\/(github\.com\/)?/, "");

/** Reads the branch now, not at the next hourly look. Every deployment hears of a newer version by itself. */
export function CheckForUpdates({ api, runner, products, onSource, disabled }: {
  api: DeployerApi; runner: Runner; products: ProductId[]; onSource: (source: SourceView) => void; disabled?: boolean;
}) {
  const check = async () => {
    for (const product of new Set(products)) onSource(await api.checkSource(product));
    return { ok: true as const, value: null };
  };
  return (
    <Button onClick={() => void runner.call("updates", check)} disabled={disabled || runner.busy !== null}>
      {runner.busy === "updates" ? "Checking…" : "Check for updates"}
    </Button>
  );
}

/** What the last look found: `found`, or why there was no answer, and when that was. */
export function LastCheck({ source, found }: { source: SourceView | null; found: string }) {
  const at = source?.checkedAt && new Date(source.checkedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  if (source?.problem) return <p role="status">The last check did not work. {source.problem.title} {source.problem.hint}</p>;
  return <p role="status">{found}{at && ` Last checked ${at}.`}</p>;
}

/** The three fields that say where a product is. */
export function SourceFields({ name, repository, branch, token, source, errors, onRepository, onBranch, onToken }: {
  name: string; repository: string; branch: string; token: string | undefined; source: SourceView | null; errors: FieldErrors;
  onRepository: (value: string) => void; onBranch: (value: string) => void; onToken: (value: string | undefined) => void;
}) {
  const same = repository.trim() === source?.repository;
  return (
    <>
      <TextField
        label="Repository" value={repository} error={errors.repository} onChange={onRepository}
        hint={`Such as your-organization/${source ? source.repository.split("/").at(-1) : "your-product"} on github.com, or the whole address on your own GitHub Enterprise or Forgejo server.`}
      />
      <TextField label="Branch" value={branch} error={errors.branch} onChange={onBranch} />
      <TextField
        label="Access token (only for a private repository)" secret value={token ?? ""} error={errors.token}
        hint={`${source?.token === "saved" && same ? "A token is saved. Leave this empty to keep it. " : ""}Create one that may do nothing but read this repository. Each server you deploy keeps a copy, to download ${name}.`}
        onChange={(value) => onToken(value || undefined)}
      />
      <Help question="Do I need a token, and how do I create one?" open={errors.token !== undefined}>
        <p>Not for a public repository, which anyone can open without signing in. For a private one:</p>
        <p>On GitHub, open <b>Settings</b>, <b>Developer settings</b>, <b>Personal access tokens</b>, then <b>Fine-grained tokens</b>, and generate a new one. As the resource owner, choose whoever owns the repository. Under <b>Repository access</b>, choose <b>Only select repositories</b> and pick this one. Under permissions, give <b>Contents</b> the access <b>Read-only</b>.</p>
        <p>On Forgejo, open <b>Settings</b>, then <b>Applications</b>, and generate a token. Under <b>Repository and organization access</b>, choose <b>Specific repositories</b> and pick this one. Under permissions, give <b>repository</b> the access <b>Read</b>.</p>
        <p>An organization on GitHub may have to approve the token before it works. When it expires, enter a new one here: servers get it with their next update.</p>
      </Help>
      {source && source.token !== "none" && same && !token && (
        <Checkbox label="Remove the saved token" hint="For a repository that is public now." checked={token === ""} onChange={(remove) => onToken(remove ? "" : undefined)} />
      )}
    </>
  );
}

export function Source({ api, name, source, onSource, onBack }: {
  api: DeployerApi; name: string; source: SourceView; onSource: (source: SourceView) => void; onBack: () => void;
}) {
  const runner = useRunner();
  const [repository, setRepository] = useState(source.repository);
  const [branch, setBranch] = useState(source.branch);
  const [token, setToken] = useState<string | undefined>(undefined);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [saved, setSaved] = useState(false);
  useFocusInvalid(errors);
  const busy = runner.busy !== null;
  const standard = source.isDefault ? undefined : PUBLIC[source.product];
  const save = async (input: SourceInput) => {
    setErrors({});
    setSaved(false);
    const result = await runner.call("save", () => api.saveSource(input, source.product), true);
    if (!result) return;
    if (!result.ok) {
      runner.setError(result.error);
      return setErrors(result.fields ?? {});
    }
    setRepository(result.value.repository);
    setBranch(result.value.branch);
    setToken(undefined);
    setSaved(true);
    onSource(result.value);
  };
  return (
    <Page
      title={`Where ${name} comes from`} error={runner.error} back={{ label: "Back", onClick: onBack }}
      lead="New servers and updates are built from the newest version on one branch of a repository on GitHub or Forgejo. Use your organization's own copy to decide yourself what gets deployed."
      primary={{ label: runner.busy === "save" ? "Checking the repository…" : "Save", onClick: () => void save({ repository, branch, token }), disabled: busy }}
    >
      {saved && <Panel tone="note"><p role="status">Saved. Servers that already run change with their next update, never by themselves.</p></Panel>}
      {!runner.error && source.problem && <ErrorPanel error={source.problem} />}
      <Panel title={source.commit ? `Newest version: ${source.commit.slice(0, 7)}` : "No version found yet"}>
        <p>
          From {shortRepository(source.repository)}, branch {source.branch}.
          {source.checkedAt ? ` Checked ${new Date(source.checkedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}.` : source.commit ? " This is the one that came with the Deployer." : ""}
        </p>
        <CheckForUpdates api={api} runner={runner} products={[source.product]} onSource={onSource} />
      </Panel>
      <SourceFields
        name={name} repository={repository} branch={branch} token={token} source={source} errors={errors}
        onRepository={setRepository} onBranch={setBranch} onToken={setToken}
      />
      {standard && (
        <Button
          onClick={() => {
            const { repository, branch } = standard;
            setRepository(repository);
            setBranch(branch);
            void save({ repository, branch, token: "" });
          }}
          disabled={busy}
        >
          Use the public {standard.name} repository
        </Button>
      )}
    </Page>
  );
}

/** Another repository or branch for one running server. Goes outside the page, which is a form. */
export function SwitchDialog({ api, runner, view, source, onRefused, onClose }: {
  api: DeployerApi; runner: Runner; view: DeploymentView;
  /** Where its updates come from now. */
  source: SourceView;
  /** Something else than these fields is missing: a question or a setting that is new in that version. */
  onRefused: (fields: FieldErrors, error: UserError) => void; onClose: () => void;
}) {
  const [repository, setRepository] = useState(source.repository);
  const [branch, setBranch] = useState(source.branch);
  const [token, setToken] = useState<string | undefined>(undefined);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [older, setOlder] = useState(false);
  /** What the warning is about: "common", or the fields above. */
  const [asked, setAsked] = useState<"common" | "fields">("fields");
  useFocusInvalid(errors);
  const what = whatOf(view);
  const busy = runner.busy !== null;
  const warning = errors[OLDER_FIELD];
  /** Another place needs another yes. */
  const edit = <T,>(set: (value: T) => void) => (value: T) => {
    set(value);
    setOlder(false);
    setErrors({});
  };
  const check = async (kind: "common" | "fields", agreed: boolean) => {
    if (busy) return;
    setAsked(kind);
    setErrors({});
    if (!agreed) setOlder(false);
    const result = await runner.call("switch", () => api.switchSource(view.id, kind === "common" ? "common" : { repository, branch, token }, agreed), true);
    if (!result) return;
    if (result.ok) return onClose();
    const fields = result.fields ?? {};
    const own = Object.keys(fields).every((field) => ["repository", "branch", "token", OLDER_FIELD].includes(field));
    if (!own) return onRefused(fields, result.error);
    setErrors(fields);
    // The warning says it all.
    runner.setError(fields[OLDER_FIELD] ? null : result.error);
  };
  return (
    <Dialog title="Change the repository or branch" onClose={onClose}>
      <form onSubmit={(e) => { e.preventDefault(); if (!warning || older) void check(warning ? asked : "fields", older); }}>
        <p>
          This server is deployed again with the newest version from there, and its updates come from there afterwards. {what.holds} stay.
          Other servers don't change. You see the plan before anything happens. Take a backup first.
        </p>
        <SourceFields
          name={what.name} repository={repository} branch={branch} token={token} source={source} errors={errors}
          onRepository={edit(setRepository)} onBranch={edit(setBranch)} onToken={edit(setToken)}
        />
        {warning && (
          <div role="alert">
            <Panel tone="warn" title="This may be a step back">
              <p>
                {warning} {what.Name} brings its data up to date when a newer version starts, and an older one may not be able to read it any more.
                The Deployer can't convert it back. It is safest to wait until the branch has caught up, or to try this on another server first.
              </p>
              <Checkbox label="I have a backup. Check the plan anyway." checked={older} onChange={setOlder} />
            </Panel>
          </div>
        )}
        {view.ownSource && (
          <p>
            <Button kind="link" onClick={() => void check("common", false)} disabled={busy}>Use the same source as other {what.name} servers again</Button>
          </p>
        )}
        {runner.error && <ErrorPanel error={runner.error} />}
        <div className="dialog-actions">
          <Button onClick={onClose}>Cancel</Button>
          <button type="submit" className="button primary" disabled={busy || (warning !== undefined && !older)}>{runner.busy === "switch" ? "Checking the repository…" : "Check the plan"}</button>
        </div>
      </form>
    </Dialog>
  );
}

/** A product somebody can choose. `state`: "listed" comes with the Deployer's list and was not read yet; only "added" can be removed. */
export interface Offer {
  id: ProductId;
  name: string;
  summary: string;
  repository?: string;
  state: "listed" | "known" | "added";
}

/** The Deployer itself, as a server. It is offered on the first page too. */
export const DEPLOYER_OFFER: Offer = {
  id: "deployer", name: "Deployer server", summary: "This Deployer as a server that administrators open in a browser.", state: "known",
};

/** DraftMesh, then everything else by name. */
export function offersOf(products: ProductInfo[], listed: ListedProduct[]): Offer[] {
  const known = products.filter(({ id }) => id !== "deployer").map(({ id, name, summary }): Offer => (
    { id, name, summary, state: id === "draftmesh" || listed.some((item) => item.id === id) ? "known" : "added" }));
  const rest = listed.filter(({ id }) => !products.some((product) => product.id === id))
    .map(({ id, name, summary, repository }): Offer => ({ id, name, summary, repository, state: "listed" }));
  return [...known, ...rest].sort((a, b) => Number(b.id === "draftmesh") - Number(a.id === "draftmesh") || a.name.localeCompare(b.name));
}

/** Everything the Deployer can set up. */
export function Products({ api, runner, offers, sources, onSource, onAdd, onStart, onChanged, onBack }: {
  api: DeployerApi; runner: Runner; offers: Offer[]; sources: Readonly<Record<ProductId, SourceView>>;
  onSource: (product: ProductId) => void; onAdd: () => void; onStart: (product: ProductId) => void; onChanged: () => void; onBack: () => void;
}) {
  const busy = runner.busy !== null;
  const remove = async (product: ProductId) => {
    if ((await runner.call("remove", () => api.removeProduct(product)))?.ok) onChanged();
  };
  return (
    <Page title="Products" error={runner.error} back={{ label: "Back", onClick: onBack, disabled: busy }} lead="Choose what to put on a server.">
      <AddHere onAdd={onAdd} disabled={busy} />
      <ul className="deployments">
        {offers.map(({ id, name, summary, repository, state }) => {
          const source = state === "listed" ? undefined : sources[id];
          return (
            <li key={id} className="panel">
              <div>
                <h2>{name}</h2>
                <p>{summary}</p>
                {source ? <p className="muted">{shortRepository(source.repository)}, branch {source.branch}</p>
                  : repository && <p className="muted">{shortRepository(repository)}</p>}
                {source?.problem && <p className="deployment-problem"><b>{source.problem.title}</b> {source.problem.hint}</p>}
              </div>
              <div className="deployment-actions">
                {state === "added" && <Button kind="link" label={`Remove ${name}`} disabled={busy} onClick={() => void remove(id)}>Remove</Button>}
                {state !== "listed" && <Button label={`${name} source`} onClick={() => onSource(id)} disabled={busy || !source}>Source</Button>}
                <Button label={`Set up ${name}`} onClick={() => onStart(id)} disabled={busy}>{runner.busy === `add ${id}` ? "Getting it ready…" : "Set up"}</Button>
              </div>
            </li>
          );
        })}
      </ul>
    </Page>
  );
}

/** The way to a product that is not in the list. */
export const AddHere = ({ onAdd, disabled }: { onAdd: () => void; disabled: boolean }) => (
  <section className="panel add-here">
    <div>
      <h2>Add a product here</h2>
      <p>Is yours not in the list? Any product whose repository on GitHub or Forgejo has a deployer.json works.</p>
    </div>
    <Button onClick={onAdd} disabled={disabled}>Add a product</Button>
  </section>
);

export function AddProduct({ api, onAdded, onBack }: { api: DeployerApi; onAdded: (product: ProductInfo) => void; onBack: () => void }) {
  const runner = useRunner();
  const [input, setInput] = useState<SourceInput>({ repository: "", branch: "main" });
  const [errors, setErrors] = useState<FieldErrors>({});
  useFocusInvalid(errors);
  const add = async () => {
    setErrors({});
    const result: Result<ProductInfo> | undefined = await runner.call("add", () => api.addProduct(input), true);
    if (result?.ok) return onAdded(result.value);
    if (!result) return;
    runner.setError(result.error);
    setErrors(result.fields ?? {});
  };
  return (
    <Page
      title="Add a product" error={runner.error} back={{ label: "Back", onClick: onBack, disabled: runner.busy !== null }}
      lead="The Deployer reads the product's deployer.json, which says how to install it and what to ask."
      primary={{ label: runner.busy === "add" ? "Reading the repository…" : "Add", onClick: () => void add(), disabled: runner.busy !== null }}
    >
      <Panel tone="warn" title="Only add software you trust">
        <p>Its developers decide what runs on the servers you set up for it, with full control over those servers.</p>
      </Panel>
      <SourceFields
        name="the product" repository={input.repository} branch={input.branch} token={input.token} source={null} errors={errors}
        onRepository={(repository) => setInput({ ...input, repository })} onBranch={(branch) => setInput({ ...input, branch })}
        onToken={(token) => setInput({ ...input, token })}
      />
    </Page>
  );
}
