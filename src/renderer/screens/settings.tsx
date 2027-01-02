import { useLayoutEffect, useRef, useState } from "react";
import { answerField, type Question } from "../../shared/contract";
import type { AppInfo, DeployerApi, DeploymentView, FieldErrors, SettingsInput, SignInSettings, SourceView, TargetOptions, UserError } from "../../shared/contract";
import { cleanDomain, matchZone, secretIsStale, hasSignInChoice, sizeText, suggestionFor, TARGETS, usableSizes, usd, whatOf } from "../steps";
import { pickSize } from "../../shared/suggest";
import { Button, Checkbox, Help, LinkButton, Page, Panel, RadioCards, SelectField, TextField, type PageAction, type Runner } from "../ui";
import { Instruction } from "./connect";
import { DnsChoice, useDnsChoice } from "./dns";
import { EmailChoice, trimEmail } from "./email";
import { shortRepository } from "./source";
import { SsoPanel, useSso } from "./sso";

const lower = (text: string): string => text.charAt(0).toLowerCase() + text.slice(1);

export interface OptionsState {
  value: TargetOptions | null;
  /** The lists are for the region in the form. */
  current: boolean;
  loading: boolean;
  error: UserError | null;
  retry: () => void;
}

export interface SettingsProps {
  api: DeployerApi;
  runner: Runner;
  view: DeploymentView;
  /** Saved settings with this session's edits. */
  form: SettingsInput;
  edit: (change: Partial<SettingsInput>) => void;
  options: OptionsState;
  errors: FieldErrors;
  saveLabel: string;
  back?: PageAction;
  onSave: (change?: Partial<SettingsInput>) => void;
}

const Notices = ({ options }: { options: OptionsState }) =>
  options.value && options.value.notices.length > 0 ? (
    <Panel tone="note">{options.value.notices.map((n) => <p key={n}>{n}</p>)}</Panel>
  ) : null;

export function Address({ api, runner, view, info, form, edit, options, errors, saveLabel, back, onSave }: SettingsProps & { info: AppInfo | null }) {
  const [create, setCreate] = useState(view.settings.domain === "" || view.settings.dnsZone !== "");
  const domain = cleanDomain(form.domain);
  const zones = options.value?.dnsZones ?? [];
  const zone = matchZone(domain, zones);
  const saved = view.settings.dnsZone;
  // The saved zone is not among the account's, or the account can't be asked. Dropping it silently
  // would delete the record of a running site, so it stays until the user turns it off.
  const keeps = !zone && saved !== "" && !zones.some((z) => z.value === saved)
    && (zones.length === 0 || domain === view.settings.domain);
  const dnsZone = create ? zone?.value ?? (keeps ? saved : "") : "";
  const dns = useDnsChoice({
    api, runner, view, domain, errors,
    // A choice that is not stored yet belongs to the domain it was made with.
    start: { dnsHost: form.dnsHost, domain: form.dnsHost === view.settings.dnsHost ? view.settings.domain : domain },
  });
  // Connecting takes a while, and the user can leave or change something meanwhile. Then nothing is saved.
  const answers = JSON.stringify([domain, dnsZone, dns.key]);
  const latest = useRef<string | null>(answers);
  // Before the next click can come, or its answers would look out of date.
  useLayoutEffect(() => { latest.current = answers; });
  useLayoutEffect(() => () => { latest.current = null; }, []);
  const save = async () => {
    const dnsHost = dnsZone === "" ? await dns.resolve() : null;
    if (dnsHost !== undefined && latest.current === answers) onSave(domain === "" ? { domain, dnsZone } : { domain, dnsZone, dnsHost });
  };
  const choice = <DnsChoice api={api} runner={runner} view={view} info={info} domain={domain} choice={dns}
    limit={{ on: form.onlyCloudflare, onChange: (onlyCloudflare) => edit({ onlyCloudflare }) }} />;
  const provider = TARGETS[view.target].name;
  const deployer = view.product === "deployer";
  const { exampleDomain: example } = view.about;
  return (
    <Page
      title="Choose the web address" back={back} error={runner.error ?? options.error}
      errorAction={!runner.error && options.error ? { label: "Try again", onClick: options.retry } : undefined}
      lead={`${deployer ? "Administrators open the Deployer" : `People open ${view.about.name}`} at this address. Use a domain you own, or a name in front of it.`}
      primary={{ label: saveLabel, onClick: () => void save(), disabled: runner.busy !== null || options.loading || (dnsZone === "" && dns.loading) }}
    >
      <TextField
        label="Domain" placeholder={example} value={form.domain} error={errors.domain}
        hint={`For example ${example}. Leave out https:// and anything after the name.`}
        onChange={(value) => edit({ domain: value })} onBlur={() => { if (domain !== form.domain) edit({ domain }); }}
      />
      <Help question="Which address should I use?">
        <p>If the domain already has a website, put a name in front of it, such as {example}. The website and your email stay as they are.</p>
        <p>Use the domain by itself only if nothing else is there: whatever people find at that address today would be replaced.</p>
        <p><b>No domain yet?</b> Buy one first from any company that sells domains. The server needs one for its secure connection, so an IP address is not enough.</p>
      </Help>
      {errors.dnsZone && <p className="field-error" role="alert">{errors.dnsZone}</p>}
      {!dns.byApp && options.value?.dnsNotice && <Panel tone="note"><p>{options.value.dnsNotice}</p></Panel>}
      {options.loading ? (
        <p className="muted" role="status">Looking for domains in your account…</p>
      ) : zone ? (
        <>
          <Checkbox
            label="Create the address record for me" checked={create} onChange={setCreate}
            hint={`${zone.label.replace(/\.$/, "")} is managed in your ${provider} account, so the app can point the address at the new server.`}
          />
          {!create && choice}
        </>
      ) : domain === "" && zones.length > 0 ? (
        <Panel tone="note" title={`Domains in your ${provider} account`}>
          <p>{zones.map((z) => z.label.replace(/\.$/, "")).join(", ")}. For an address in one of these, the app can create the address record itself.</p>
        </Panel>
      ) : (
        <>
          {keeps && (
            <Checkbox
              label="Keep creating the address record for me" checked={create} onChange={setCreate}
              hint={options.value
                ? `The connected ${provider} account does not offer the domain this was set up with. Connect the account that manages the domain, or turn this off and add the record yourself.`
                : `This stays as you saved it: the app can't look up the domains in your ${provider} account right now. Turn it off to add the record yourself.`}
            />
          )}
          {!(keeps && create) && choice}
        </>
      )}
    </Page>
  );
}

const NEW_PROJECT = "new:";

function ProjectField({ view, form, edit, options, errors }: Pick<SettingsProps, "view" | "form" | "edit" | "errors"> & { options: TargetOptions }) {
  const { project } = form;
  const aws = view.target === "aws";
  const { choices, usual } = options.projects ?? { choices: [], usual: null };
  // A new one from an earlier visit may have been created since.
  const listed = project?.id === "" ? choices.find((c) => c.label === project.name) : undefined;
  const [naming, setNaming] = useState(project?.id === "" && !listed);
  // Unless something chooses for it, a new server goes to the default project, and one that exists stays where it is.
  const usually = aws ? "No project" : view.hasResources ? "Leave it where it is" : usual ? `${usual.label} (your default project)` : "Your default project";
  const offered = [
    { value: "", label: usually },
    ...(view.hasResources || !usual ? choices : choices.filter((c) => c.value !== usual.value)).map((c) => ({ value: `id:${c.value}`, label: c.label })),
    ...(project?.id && !choices.some((c) => c.value === project.id) ? [{ value: `id:${project.id}`, label: project.name }] : []),
    { value: NEW_PROJECT, label: "Create a new project" },
  ];
  const id = listed?.value ?? project?.id ?? "";
  const value = naming ? NEW_PROJECT : project === null || (!view.hasResources && id === usual?.value) ? "" : `id:${id}`;
  const choose = (next: string) => {
    setNaming(next === NEW_PROJECT);
    const chosen = offered.find((c) => c.value === next);
    edit({ project: next === NEW_PROJECT ? { id: "", name: "" } : next === "" || !chosen ? null : { id: next.slice(3), name: chosen.label } });
  };
  return (
    <>
      <SelectField
        label="Project" value={value} error={naming ? undefined : errors.project} choices={offered} onChange={choose}
        hint={aws
          ? "Groups the server with other things in your account. AWS has no projects of its own, so the app puts a tag named Project on everything it creates."
          : "Groups the server with other things in your DigitalOcean account. It changes nothing about how the server works."}
      />
      {naming && (
        <TextField
          label="Name of the new project" value={project?.name ?? ""} error={errors.project}
          hint={aws ? undefined : "If your account has a project with this name already, the app uses that one."}
          onChange={(name) => edit({ project: { id: "", name } })}
        />
      )}
    </>
  );
}

/** In the place of the choice, so that nobody wonders where it is. */
function NoProjects({ view, form, problem, onConnect, disabled }: Pick<SettingsProps, "view" | "form"> & { problem: UserError; onConnect: () => void; disabled: boolean }) {
  const goes = form.project ? `The project stays ${form.project.name}, as you saved it.`
    : view.hasResources ? "The server stays in the project it is in." : "If you continue, the server goes to your default project. You can move it later.";
  return (
    <Panel tone="warn" title="You can't choose a project yet">
      <p>The app could not see the projects in your {TARGETS[view.target].account}. {problem.title} {problem.hint}</p>
      <p>{goes}</p>
      <Button onClick={onConnect} disabled={disabled}>Connect with another token</Button>
    </Panel>
  );
}

export function Server({ runner, view, form, edit, options, errors, saveLabel, back, onSave, onConnect }: SettingsProps & { onConnect: () => void }) {
  const { value, loading } = options;
  const fixed = view.hasResources;
  const sizes = value ? usableSizes(value.sizes, form.image, view.about.memoryGb) : [];
  // A server that is there keeps its size, whatever the provider offers now.
  const none = value !== null && sizes.length === 0 && !fixed;
  const suggested = suggestionFor(view);
  const fitting = suggested && pickSize(sizes, suggested);
  return (
    <Page
      title="Choose the server" back={back}
      lead="If you are not sure, keep the suggested choices. You can change the size later."
      error={runner.error ?? options.error}
      errorAction={!runner.error && options.error ? { label: "Try again", onClick: options.retry } : undefined}
      primary={{ label: saveLabel, onClick: () => onSave(form.project ? { project: { ...form.project, name: form.project.name.trim() } } : undefined), disabled: runner.busy !== null || !options.current || none }}
    >
      <Notices options={options} />
      {!value && loading && <p className="muted" role="status">Loading the choices from your account…</p>}
      {value && (
        <>
          {view.canSetProject && value.projects && (value.projects.problem
            ? <NoProjects view={view} form={form} problem={value.projects.problem} onConnect={onConnect} disabled={runner.busy !== null} />
            : <ProjectField view={view} form={form} edit={edit} options={value} errors={errors} />)}
          {fixed && <Panel tone="note"><p>The region and the name can't change once the server exists.</p></Panel>}
          <SelectField
            label="Region" hint="Choose one close to the people who will use it." value={form.region} error={errors.region}
            choices={value.regions} disabled={fixed} onChange={(region) => edit({ region, zone: "" })}
          />
          {value.zones.length > 0 && (
            <SelectField
              label="Zone" hint="Any of them works." value={form.zone} error={errors.zone} choices={value.zones}
              disabled={fixed || loading} onChange={(zone) => edit({ zone })}
            />
          )}
          {loading ? <p className="muted" role="status">Loading the sizes for this region…</p> : none ? (
            <p className="field-error" role="alert">There is no size to choose in this region, so you can't go on with it. Choose another region.</p>
          ) : (
            <RadioCards
              legend="Size" dense value={form.size} error={errors.size} onChange={(size) => edit({ size })}
              hint={form.image.kind === "release" ? `The installation needs ${view.about.memoryGb} GB of memory, so smaller sizes are not listed.` : undefined}
              choices={sizes.map((s) => ({
                value: s.value, title: s.label, text: s.detail, badge: s.value === fitting ? "Suggested" : undefined,
                aside: s.monthlyUsd === undefined ? undefined : `${usd(s.monthlyUsd)} a month`,
              }))}
            />
          )}
          <TextField
            label={`Disk for ${lower(view.about.data.replace(/^Your /, ""))}`} type="number" min={10} suffix="GB"
            value={Number.isNaN(form.diskGb) ? "" : String(form.diskGb)} error={errors.diskGb} disabled={view.diskFixed}
            hint={view.diskFixed
              ? `The disk can't be changed any more, because it holds ${lower(view.about.data)}.`
              : suggested ? `${suggested.diskGb} GB suits what you said about its use. Leave room to grow: you can't change it after the deployment.`
              : "20 GB is a good start. Leave room to grow: you can't change it after the deployment."}
            onChange={(text) => edit({ diskGb: text === "" ? Number.NaN : Number(text) })}
          />
          <Help question="Which size and disk do I need?">
            <p><b>Size:</b> More memory (GB) helps when many people use it at the same time. A small size is enough to try it out or for a small team. You can change it later, and the site is then down for a few minutes.</p>
            <p><b>Disk:</b> It holds {lower(view.about.data)}, and nothing else. If you expect many pictures or other large files, start with more. This can't be changed later.</p>
            <p>A bigger size or disk costs more every month, whether you use it or not.</p>
          </Help>
          <details open={errors.name !== undefined || undefined}>
            <summary>Advanced</summary>
            <TextField
              label="Name in your account" value={form.name} error={errors.name} disabled={fixed}
              hint={`How the server and disk are named in ${TARGETS[view.target].name}.`}
              onChange={(name) => edit({ name })}
            />
          </details>
        </>
      )}
    </Page>
  );
}

type WorkosSettings = Extract<SignInSettings, { kind: "workos" }>;
const NO_WORKOS: WorkosSettings = { kind: "workos", clientId: "", organizationId: "", joinRole: "commenter", authkitDomain: "", name: "" };

function WorkosPanel({ api, runner, view, form, edit, errors, stale, value, change }: Pick<SettingsProps, "api" | "runner" | "view" | "form" | "edit" | "errors"> & {
  stale: boolean;
  value: WorkosSettings;
  change: (part: Partial<WorkosSettings>) => void;
}) {
  const deployer = view.product === "deployer";
  return (
    <Panel title="Your WorkOS account">
      <LinkButton api={api} link="workos-guide" runner={runner}>Read the WorkOS docs</LinkButton>
      <ol className="instructions">
        <Instruction title="Choose the WorkOS environment">
          <p>Use <b>Production</b> for a server people work on. WorkOS asks for a payment method before it turns that on. <b>Staging</b> is free, and only for trying things out.</p>
          <p>If you also use WorkOS for another product, make a project for this server first. An API key can read and change everything in its environment.</p>
        </Instruction>
        <Instruction title="Create an API key and paste it here">
          <p>On the API keys page, create a key and name it after this server. If WorkOS asks for an application, choose the one whose client ID you enter here. WorkOS shows a production key only once.</p>
          <LinkButton api={api} link="workos-keys" runner={runner}>Open the API keys page</LinkButton>
          <TextField label="Client ID" value={value.clientId} error={errors.clientId} onChange={(clientId) => change({ clientId })} />
          <TextField
            label="API key" secret value={form.clientSecret ?? ""} error={errors.clientSecret}
            hint={stale
              ? "The client ID is new, so the saved key does not fit any more. Enter the new one."
              : view.hasClientSecret ? "A key is saved. Leave this empty to keep it." : "Starts with sk_. Use it only for this server."}
            onChange={(clientSecret) => edit({ clientSecret: clientSecret || undefined })}
          />
          <p>When you deploy, the app uses the key to add the addresses of {form.domain || "your site"} to WorkOS. The server keeps using it, so don't delete it in WorkOS.</p>
          <details>
            <summary>Replace the key later</summary>
            <p>Create a second key in WorkOS, enter it here and deploy. Check that you can sign in, then delete the old key in WorkOS. Do this when somebody who knew the key leaves, or when it may have leaked.</p>
          </details>
        </Instruction>
        <Instruction title="Choose who gets in">
          <TextField
            label="Organization ID (optional)" placeholder="org_…" value={value.organizationId} error={errors.organizationId}
            hint="Everyone in this WorkOS organization can sign in without an invitation, and loses access when they are removed from it. This is what SAML and SCIM need. Leave it empty to invite people yourself."
            onChange={(organizationId) => change({ organizationId })}
          />
          <LinkButton api={api} link="workos-organizations" runner={runner}>Open the organizations page</LinkButton>
          {value.organizationId.trim() !== "" && (
            <SelectField
              label="New people can" value={value.joinRole} error={undefined}
              hint={deployer
                ? "Whoever may deploy can use every cloud account that is connected there. An owner can let each person in, or take access away, later."
                : `You can change each person's role later, in ${view.about.name}.`}
              choices={deployer
                ? [{ value: "commenter", label: "Wait until an owner lets them in" }, { value: "editor", label: "Deploy right away" }]
                : [{ value: "commenter", label: "Read and comment" }, { value: "editor", label: "Read, comment and edit" }]}
              onChange={(role) => change({ joinRole: role === "editor" ? "editor" : "commenter" })}
            />
          )}
        </Instruction>
        {!deployer && view.about.signIn.workosAi && (
          <Instruction title="Let AI tools sign in (optional)">
            <TextField
              label="AuthKit domain (optional)" placeholder="example.authkit.app" value={value.authkitDomain} error={errors.authkitDomain}
              hint="Lets AI tools sign in through WorkOS. In WorkOS, also turn on client registration for MCP, under Connect and then Configuration. The app adds the address for AI tools."
              onChange={(authkitDomain) => change({ authkitDomain })}
            />
          </Instruction>
        )}
      </ol>
      <TextField
        label="Button name" placeholder="WorkOS" value={value.name} error={errors.oidcName}
        hint="Shown on the sign-in page, such as the name of your organization." onChange={(name) => change({ name })}
      />
      {view.hasResources && view.settings.signIn.kind !== "workos" && (
        <Panel tone="warn" title="Before you switch a running server">
          <p>Passwords stop working. Each person keeps their account when their WorkOS email address is the same as the one they use now, so check the owner's address first.</p>
        </Panel>
      )}
    </Panel>
  );
}

function Answer({ question, view, form, edit, error }: Pick<SettingsProps, "view" | "form" | "edit"> & { question: Question; error?: string }) {
  const { id, label, hint, type, optional } = question;
  const secret = type === "password";
  const saved = secret && view.answered.includes(id);
  return (
    <TextField
      label={optional ? `${label} (optional)` : label} secret={secret} error={error}
      hint={[hint, saved && "An answer is saved. Leave this empty to keep it."].filter(Boolean).join(" ") || undefined}
      value={(secret ? form.secretAnswers?.[id] : form.answers[id]) ?? ""}
      onChange={(value) => {
        if (!secret) return edit({ answers: { ...form.answers, [id]: value } });
        const { [id]: _old, ...others } = form.secretAnswers ?? {};
        edit({ secretAnswers: value === "" ? others : { ...others, [id]: value } });
      }}
    />
  );
}

export function SignIn({ api, runner, view, form, edit, errors, saveLabel, back, onSave, source }: SettingsProps & { source: SourceView | null }) {
  const deployer = view.product === "deployer";
  const { signIn: offered } = view.about;
  const choice = hasSignInChoice(view.about);
  const [networks, setNetworks] = useState(form.allowedNetworks.join(", "));
  const saved = view.settings.signIn;
  const [oidc, setOidc] = useState(
    form.signIn.kind === "oidc" ? form.signIn : saved.kind === "oidc" ? saved : { kind: "oidc" as const, issuer: "", clientId: "", name: "" },
  );
  const [workos, setWorkos] = useState(form.signIn.kind === "workos" ? form.signIn : saved.kind === "workos" ? saved : NO_WORKOS);
  const [image, setImage] = useState(form.image.kind === "custom" ? form.image.image : "");
  const on = form.signIn.kind === "oidc";
  const stale = secretIsStale(view, form);
  const change = (part: Partial<typeof oidc>) => {
    const next = { ...oidc, ...part };
    setOidc(next);
    edit({ signIn: next });
  };
  const sso = useSso(oidc.issuer, (issuer) => change({ issuer }));
  const [tried, setTried] = useState(false);
  const gaps = on ? sso.missing(Boolean(form.clientSecret) || (view.hasClientSecret && !stale)) : {};
  const changeWorkos = (part: Partial<WorkosSettings>) => {
    const next = { ...workos, ...part };
    setWorkos(next);
    edit({ signIn: next });
  };
  const save = () => {
    setTried(true);
    if (Object.keys(gaps).length > 0) return;
    const signIn: SignInSettings = on
      ? { ...oidc, issuer: oidc.issuer.trim(), clientId: oidc.clientId.trim(), name: oidc.name.trim() || sso.button }
      : form.signIn.kind === "workos"
        ? {
            ...workos, clientId: workos.clientId.trim(), organizationId: workos.organizationId.trim(),
            authkitDomain: cleanDomain(workos.authkitDomain), name: workos.name.trim() || "WorkOS",
          }
        : { kind: "builtin" };
    onSave({ signIn, email: trimEmail(form.email), allowedNetworks: deployer ? networks.split(/[\s,]+/).filter(Boolean) : [], image: form.image.kind === "custom" ? { kind: "custom", image: image.trim() } : form.image });
  };
  return (
    <Page
      title={deployer ? "Choose who can use the Deployer" : choice ? "Choose how people sign in" : `Set up ${view.about.name}`} error={runner.error} back={back}
      lead={deployer ? "Whoever gets in can change every server it manages. You create the owner account at the end, and invite the other administrators from there."
        : choice || view.about.email || view.about.questions.length > 0 ? undefined : `There is nothing to choose here. ${whatOf(view).Name} takes care of sign-in itself.`}
      primary={{ label: saveLabel, onClick: save, disabled: runner.busy !== null }}
    >
      {deployer && (
        <TextField
          label="Only open from these networks (recommended)" placeholder="203.0.113.0/24, 198.51.100.7" value={networks} error={errors.allowedNetworks}
          hint="Your organization's internet addresses, or ranges of them, with commas in between. Include the network you are on now, or you can't open it yourself. If you leave this empty, anyone on the internet can reach the sign-in page."
          onChange={(text) => { setNetworks(text); edit({ allowedNetworks: text.split(/[\s,]+/).filter(Boolean) }); }}
        />
      )}
      {deployer && (
        <Help question="How do I find my network's address?">
          <p>Ask whoever looks after your office network or VPN for its public internet address. Addresses that start with 10. or 192.168. are only used inside a network and don't work here.</p>
          <p>Connections at home and on phones often get a new address, which would lock you out. If your organization has a VPN, enter the VPN's address and connect through it.</p>
          <p>If you do get locked out, change the networks here, in this app, and deploy again.</p>
        </Help>
      )}
      {view.about.questions.map((question) => (
        <Answer key={question.id} question={question} view={view} form={form} edit={edit} error={errors[answerField(question.id)]} />
      ))}
      {choice && <RadioCards
        legend="Sign-in" hideLegend={!deployer && view.about.questions.length === 0} value={form.signIn.kind} error={errors.signIn}
        // A secret typed for one provider is never sent to another.
        onChange={(kind) => edit({ signIn: kind === "oidc" ? oidc : kind === "workos" ? workos : { kind: "builtin" }, clientSecret: undefined })}
        choices={[
          { value: "builtin", title: "Email and password", badge: "Recommended", text: `${deployer ? "Administrators" : "People"} get an account on your server. Nothing else to set up.` },
          { value: "oidc", title: "Single sign-on", text: "People use the accounts your organization already has: Microsoft Entra ID, Okta, Google Workspace, Keycloak or another provider." },
          { value: "workos", title: "WorkOS", text: "For larger organizations: SAML sign-in, and access that follows your company directory (SCIM). Needs a WorkOS account." },
        ].filter(({ value }) => (value === "builtin" ? offered.builtin : value === "oidc" ? offered.oidc !== null : offered.workos)) as { value: SignInSettings["kind"]; title: string; text: string; badge?: string }[]}
      />}
      {choice && (
        <Help question="Which sign-in should I choose?">
          {offered.builtin && <p><b>Email and password</b> works right away and needs no other account. {deployer ? "Everyone also enters a code from an authenticator app." : "It suits a small team, or trying things out."}</p>}
          {offered.oidc !== null && <p><b>Single sign-on</b> suits an organization whose people already have accounts at Microsoft, Google, Okta or a similar provider. They need no new password. You need somebody who may add an application there.</p>}
          {offered.workos && <p><b>WorkOS</b> is a service between your server and your organization's sign-in. Choose it if your organization asks for SAML{!deployer && ", or wants people who leave the company directory to lose access by themselves"}. WorkOS charges for each such connection.</p>}
          <p>If you are not sure, keep the first one. You can change it later in the settings.</p>
        </Help>
      )}
      {!choice && errors.signIn && <p className="field-error" role="alert">{errors.signIn}</p>}
      {form.signIn.kind === "workos" && (
        <WorkosPanel
          api={api} runner={runner} view={view} form={form} edit={edit} errors={errors} stale={stale}
          value={workos} change={changeWorkos}
        />
      )}
      {on && (
        <SsoPanel
          api={api} runner={runner} view={view} form={form} edit={edit} errors={tried ? { ...errors, ...gaps } : errors} stale={stale}
          sso={sso} value={oidc} change={change}
        />
      )}
      {view.about.email && <EmailChoice api={api} runner={runner} view={view} form={form} edit={edit} errors={errors} />}
      {view.about.customImage && <details open={errors.image !== undefined || undefined}>
        <summary>Advanced</summary>
        <RadioCards
          legend={`${deployer ? "Deployer" : view.about.name} version`} dense value={form.image.kind}
          onChange={(kind) => edit({ image: kind === "custom" ? { kind, image } : { kind } })}
          choices={[
            { value: "release", title: "Standard release", text: source ? `The newest version in ${shortRepository(source.repository)}, branch ${source.branch}.` : "The newest version." },
            { value: "custom", title: "Custom image", text: "A container image your organization publishes." },
          ]}
        />
        <Help question="When do I need a custom image?">
          <p>Almost never. Choose it only if your organization builds and publishes its own container image, for example with changes of its own.</p>
          <p>The app then offers no updates for this server. To move to another version, you change the image here.</p>
        </Help>
        {form.image.kind === "custom" && (
          <TextField
            label="Image address" placeholder="registry.example.com/draftmesh:1.2.3" value={image} error={errors.image}
            hint="The server must be able to download it without signing in."
            onChange={(value) => { setImage(value); edit({ image: { kind: "custom", image: value } }); }}
          />
        )}
      </details>}
    </Page>
  );
}
