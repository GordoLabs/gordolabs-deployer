import { useEffect, useState, type KeyboardEvent, type ReactNode } from "react";
import type { AppInfo, Credentials, DeployerApi, DeploymentView, FieldErrors, PickedFile } from "../../shared/contract";
import { ReplaceEverywhere, SavedKeyChoice, useSavedKeys } from "../saved-keys";
import { TARGETS } from "../steps";
import { GOOGLE_ISSUER, GOOGLE_SUBJECT } from "../../shared/google";
import { saveFile } from "../save-file";
import { Button, Checkbox, CopyRow, FileField, Help, LinkButton, Page, Panel, RadioCards, TextField, useFocusInvalid, useSay, type PageAction, type Runner } from "../ui";

interface Secrets {
  token: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  clientSecret: string;
  password: string;
  passphrase: string;
}
const NO_SECRETS: Secrets = { token: "", accessKeyId: "", secretAccessKey: "", sessionToken: "", clientSecret: "", password: "", passphrase: "" };

const TITLES: Record<DeploymentView["target"], string> = {
  digitalocean: "Connect your DigitalOcean account",
  aws: "Connect your AWS account",
  azure: "Connect your Azure subscription",
  gcp: "Connect your Google Cloud project",
  server: "Connect to your server",
};

export const Instruction = ({ title, children }: { title: string; children: ReactNode }) => (
  <li><h2>{title}</h2>{children}</li>
);

export function Connect({ api, runner, view, info, back, onDone }: {
  api: DeployerApi; runner: Runner; view: DeploymentView; info: AppInfo | null; back?: PageAction; onDone: () => void;
}) {
  const { target } = view;
  const say = useSay();
  const [again, setAgain] = useState(false);
  const [secrets, setSecrets] = useState(NO_SECRETS);
  const [awsKind, setAwsKind] = useState<"keys" | "profile">("keys");
  const [profiles, setProfiles] = useState<string[]>([]);
  const [profile, setProfile] = useState("");
  const [azure, setAzure] = useState({ tenantId: "", clientId: "", subscriptionId: "" });
  const [googleKind, setGoogleKind] = useState<"file" | "pool">("file");
  const [google, setGoogle] = useState({ identityProvider: "", serviceAccount: "" });
  const [downloaded, setDownloaded] = useState<string | null>(null);
  const [file, setFile] = useState<PickedFile | null>(null);
  const [server, setServer] = useState({ host: "", port: "22", user: "root" });
  const [auth, setAuth] = useState<"password" | "keyFile">("password");
  const [offered, setOffered] = useState<{ fingerprint: string; previous?: string } | null>(null);
  const [remember, setRemember] = useState(false);
  const saved = useSavedKeys(api, view.id, null, view.credentials !== "missing");
  const [errors, setErrors] = useState<FieldErrors>({});
  useFocusInvalid(errors);

  useEffect(() => {
    if (target !== "aws") return;
    let live = true;
    // Not being able to list profiles only hides that tab.
    api.awsProfiles().then((found) => {
      if (!live) return;
      setProfiles(found);
      setProfile(found[0] ?? "");
    }, () => {});
    return () => { live = false; };
  }, [api, target]);

  const secret = (key: keyof Secrets) => ({
    secret: true, value: secrets[key], error: errors[key],
    onChange: (value: string) => setSecrets((s) => ({ ...s, [key]: value })),
  });
  const azureId = (key: keyof typeof azure) => ({
    value: azure[key], error: errors[key], placeholder: "00000000-0000-0000-0000-000000000000",
    onChange: (value: string) => setAzure((a) => ({ ...a, [key]: value })),
  });
  const pick = (purpose: "gcp-key" | "ssh-key") =>
    runner.quiet(api.pickFile(purpose).then((picked) => { if (picked) setFile(picked); }));

  const downloadKey = async () => {
    const result = await runner.call("key", () => api.googleKey(view.id));
    if (!result?.ok) return;
    saveFile(result.value.fileName, result.value.json, "application/json");
    setDownloaded(result.value.fileName);
  };

  /** The credentials, or what is missing. */
  const collect = (): Credentials | FieldErrors => {
    const missing: FieldErrors = {};
    const need = (key: string, value: string, message: string) => {
      if (value.trim() === "") missing[key] = message;
      return value.trim();
    };
    let result: Credentials;
    switch (target) {
      case "digitalocean":
        result = { target, token: need("token", secrets.token, "Paste the token.") };
        break;
      case "aws":
        result = awsKind === "profile"
          ? { target, kind: "profile", profile }
          : {
              target, kind: "keys",
              accessKeyId: need("accessKeyId", secrets.accessKeyId, "Paste the access key ID."),
              secretAccessKey: need("secretAccessKey", secrets.secretAccessKey, "Paste the secret access key."),
              ...(secrets.sessionToken.trim() ? { sessionToken: secrets.sessionToken.trim() } : {}),
            };
        break;
      case "azure":
        result = {
          target,
          clientId: need("clientId", azure.clientId, "Paste the application (client) ID."),
          tenantId: need("tenantId", azure.tenantId, "Paste the directory (tenant) ID."),
          clientSecret: need("clientSecret", secrets.clientSecret, "Paste the value of the client secret."),
          subscriptionId: need("subscriptionId", azure.subscriptionId, "Paste the subscription ID."),
        };
        break;
      case "gcp":
        if (googleKind === "pool") {
          result = {
            target,
            serviceAccount: need("serviceAccount", google.serviceAccount, "Paste the email address of the service account."),
            identityProvider: need("identityProvider", google.identityProvider, "Paste the address under Default audience."),
          };
          break;
        }
        if (!file) missing.file = "Choose the key file you downloaded.";
        result = { target, keyFileRef: file?.ref ?? "" };
        break;
      case "server": {
        const port = Number(server.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) missing.port = "Enter a number from 1 to 65535.";
        if (auth === "password" && secrets.password === "") missing.password = "Enter the password.";
        if (auth === "keyFile" && !file) missing.file = "Choose your private key file.";
        result = {
          target, port,
          host: need("host", server.host, "Enter the server's address."),
          user: need("user", server.user, "Enter the user name."),
          auth: auth === "password"
            ? { kind: "password", password: secrets.password }
            : { kind: "keyFile", keyFileRef: file?.ref ?? "", ...(secrets.passphrase ? { passphrase: secrets.passphrase } : {}) },
        };
      }
    }
    return Object.keys(missing).length > 0 ? missing : result;
  };

  const everywhere: [everywhere?: boolean] = saved.sharedWith.length > 0 ? [saved.everywhere] : [];
  const useSaved = async (from: string) => {
    // Stays the choice when the view says "connected", before this is done.
    saved.pick(from);
    const result = await runner.call("connect", () => api.connectSaved(view.id, from, ...everywhere));
    if (result?.ok) {
      saved.reload();
      setAgain(false);
      onDone();
    }
  };

  const connect = async (acceptedFingerprint?: string) => {
    if (saved.from !== null) return useSaved(saved.from);
    const credentials = collect();
    if (!("target" in credentials)) {
      setErrors(credentials as FieldErrors);
      setOffered(null);
      return;
    }
    setErrors({});
    const sent = acceptedFingerprint && credentials.target === "server" ? { ...credentials, acceptedFingerprint } : credentials;
    const result = await runner.call("connect", () => api.connect(view.id, sent as Credentials, remember, ...everywhere));
    if (!result) return;
    if (!result.ok) {
      if (result.fields) setErrors(result.fields);
      setOffered(null);
    } else if (result.value.kind === "confirmHostKey") {
      setOffered(result.value);
    } else {
      setSecrets(NO_SECRETS);
      setFile(null);
      setOffered(null);
      setAgain(false);
      saved.reload();
      onDone();
    }
  };

  const busy = runner.busy !== null;

  if (view.credentials !== "missing" && !again && !busy) {
    return (
      <Page
        key="connected" title={TITLES[target]} error={runner.error} back={back}
        primary={{ label: "Continue", onClick: onDone }}
      >
        <Panel tone="note">
          <h2>Connected</h2>
          <p>{view.accountLabel ?? `Your ${TARGETS[target].account} is connected.`}</p>
          <Button onClick={() => setAgain(true)}>Connect with different details</Button>
        </Panel>
      </Page>
    );
  }

  if (offered?.previous) {
    const { fingerprint, previous } = offered;
    return (
      <Page
        key="changed" title="The server's identity has changed" error={runner.error}
        lead={`${server.host} does not have the fingerprint the app knows it by. Your sign-in details have not been sent.`}
        primary={{ label: "Go back", onClick: () => setOffered(null), disabled: busy }}
      >
        <Panel tone="warn">
          <h2>The fingerprint the app knows</h2>
          <p className="code">{previous}</p>
          <h2>The fingerprint it has now</h2>
          <p className="code">{fingerprint}</p>
        </Panel>
        <p>This happens when the server was reinstalled, or when its address now belongs to another machine. It can also mean that someone is between you and the server, and could read what you send.</p>
        <Panel title="If you know why it changed">
          <p>Continue only if the server was reinstalled, or if your hosting provider or administrator confirms the new fingerprint.</p>
          <Button kind="danger" onClick={() => void connect(fingerprint)} disabled={busy}>{busy ? "Connecting…" : "Trust the new identity and connect"}</Button>
        </Panel>
      </Page>
    );
  }

  if (offered) {
    const { fingerprint } = offered;
    return (
      <Page
        key="fingerprint" title="Is this your server?" error={runner.error}
        lead={`This is the first time the app has reached ${server.host}. Every server has its own fingerprint, so you can tell that nobody is posing as yours.`}
        back={{ label: "No, go back", onClick: () => setOffered(null), disabled: busy }}
        primary={{ label: busy ? "Connecting…" : "Yes, this is my server", onClick: () => void connect(fingerprint), disabled: busy }}
      >
        <Panel>
          <h2>The server's fingerprint</h2>
          <p className="code">{fingerprint}</p>
        </Panel>
        <p>If your hosting provider or administrator can show you the server's fingerprint, check that it is the same.</p>
        <p>If you can't look it up, check that the address is right and that you are on a network you trust, such as your home or office. The app remembers the fingerprint and stops if it ever changes.</p>
      </Page>
    );
  }

  const fields = (
    <>
      {target === "digitalocean" && (
        <>
          <ol className="instructions">
            <Instruction title="Sign in to DigitalOcean">
              <p>If you are new there, create an account and add a payment method.</p>
              <LinkButton api={api} link="do-signup" runner={runner}>Create an account</LinkButton>
            </Instruction>
            <Instruction title="Generate a token">
              <p>On the API tokens page, choose <b>Generate New Token</b>. Name it Deployer, choose <b>Full Access</b>, then generate it.</p>
              <LinkButton api={api} link="do-token" runner={runner}>Open the API tokens page</LinkButton>
              <details>
                <summary>Limit what the token can do</summary>
                <p>Choose <b>Custom Scopes</b> instead, and allow everything under these names:</p>
                <ul className="scopes">
                  {["droplet", "block_storage", "block_storage_action", "reserved_ip", "firewall", "ssh_key"].map((s) => <li key={s}>{s}</li>)}
                </ul>
                <p>Allow reading for <b>account</b>, <b>regions</b> and <b>sizes</b>. To let the app create the address record for you, allow everything under <b>domain</b> too. To choose a project for the server, allow everything under <b>project</b>.{view.about.database && <> To let the app create a managed database or a data server, allow everything under <b>database</b> and <b>tag</b>.</>}</p>
              </details>
            </Instruction>
            <Instruction title="Copy the token and paste it here">
              <p>DigitalOcean shows it only once.</p>
              <TextField label="API token" {...secret("token")} />
              <Help question="Which token do I need?">
                <p>A personal access token from the <b>API tokens</b> page. Spaces keys are for file storage and don't work here.</p>
                <p>DigitalOcean asks when the token should expire. After that day the site keeps running, but the app needs a new token before it can change, update or delete the server.</p>
                <p><b>Lost it?</b> DigitalOcean can't show it again. Generate a new one, and delete the old one when nothing uses it.</p>
              </Help>
            </Instruction>
          </ol>
        </>
      )}

      {target === "aws" && (
        <>
          {profiles.length > 0 && <Tabs of={AWS_TABS} id="aws" value={awsKind} onChange={(kind) => { setAwsKind(kind); setErrors({}); }} />}
          {profiles.length > 0 && (
            <Help question="Access key or profile?">
              <p><b>Access key:</b> Works for everyone. You create it in AWS and paste it here.</p>
              <p><b>Profile:</b> Uses a sign-in to AWS that is already set up on this computer, for example by your IT department. There is nothing to paste. If you don't know what a profile is, use an access key.</p>
            </Help>
          )}
          {awsKind === "keys" ? (
            <div {...(profiles.length > 0 ? { role: "tabpanel", id: "aws-panel", "aria-labelledby": "aws-tab-keys" } : {})}>
              <ol className="instructions">
                <Instruction title="Sign in to AWS">
                  <p>If you are new there, create an account and add a payment method.</p>
                  <LinkButton api={api} link="aws-signup" runner={runner}>Create an account</LinkButton>
                </Instruction>
                <Instruction title="Create a user for the Deployer">
                  <p>In IAM, create a user named deployer and attach the policy <b>AmazonEC2FullAccess</b>. To let the app create the address record for you, attach <b>AmazonRoute53FullAccess</b> too.</p>
                  <LinkButton api={api} link="aws-keys" runner={runner}>Open the IAM users page</LinkButton>
                </Instruction>
                <Instruction title="Create an access key and paste it here">
                  <p>Open the user, choose <b>Security credentials</b>, then <b>Create access key</b>. AWS shows the secret part only once.</p>
                  <TextField label="Access key ID" {...secret("accessKeyId")} secret={false} />
                  <TextField label="Secret access key" {...secret("secretAccessKey")} />
                  <Help question="Which access key do I need?">
                    <p>One of the user you made for the Deployer. Don't use a key of the root user, which is the account's own sign-in: it can do everything, also close the account.</p>
                    <p>If AWS asks what the key is for, any answer gives you the same key. The user name and password for sending email through Amazon SES are something else and don't work here.</p>
                    <p><b>Lost the secret part?</b> AWS can't show it again. Create a new access key, and delete the old one when nothing uses it.</p>
                  </Help>
                  <details>
                    <summary>My access key is temporary</summary>
                    <TextField label="Session token" hint="Comes with temporary access keys. A temporary key must last until the deployment finishes." {...secret("sessionToken")} />
                  </details>
                </Instruction>
              </ol>
            </div>
          ) : (
            <div role="tabpanel" id="aws-panel" aria-labelledby="aws-tab-profile">
              <RadioCards
                legend="Profile" hint="These sign-in profiles are already set up on this computer." value={profile} onChange={setProfile} dense
                choices={profiles.map((p) => ({ value: p, title: p }))}
              />
            </div>
          )}
        </>
      )}

      {target === "azure" && (
        <ol className="instructions">
          <Instruction title="Sign in to Azure">
            <p>If you are new there, create an account and add a payment method. That gives you a subscription, which is what Azure bills.</p>
            <LinkButton api={api} link="azure-signup" runner={runner}>Create an account</LinkButton>
          </Instruction>
          <Instruction title="Create an app registration">
            <p>It is the Deployer's own sign-in. Choose <b>New registration</b>, name it deployer, leave the rest as it is, and choose <b>Register</b>. Its overview page then shows both IDs.</p>
            <LinkButton api={api} link="azure-apps" runner={runner}>Open App registrations</LinkButton>
            <TextField label="Application (client) ID" {...azureId("clientId")} />
            <TextField label="Directory (tenant) ID" {...azureId("tenantId")} />
            <Help question="Which IDs do I need?">
              <p>The two with these names on the <b>Overview</b> page of the app registration. The <b>Object ID</b> next to them looks the same and doesn't work here.</p>
              <p><b>Can't create one?</b> Some organizations allow that only to administrators. Ask yours for an app registration with the role Contributor in one subscription, and for these four values.</p>
            </Help>
          </Instruction>
          <Instruction title="Create a client secret and paste it here">
            <p>In the app registration, open <b>Certificates &amp; secrets</b> and choose <b>New client secret</b>. Azure shows its value only once.</p>
            <TextField label="Client secret" {...secret("clientSecret")} />
            <Help question="Which secret do I need?">
              <p>What stands under <b>Value</b>. The <b>Secret ID</b> next to it is only a name for it and doesn't work here.</p>
              <p>Azure asks when the secret should expire. After that day the site keeps running, but the app needs a new secret before it can change, update or delete the server.</p>
              <p><b>Lost it?</b> Azure can't show it again. Create a new one, and delete the old one when nothing uses it.</p>
            </Help>
          </Instruction>
          <Instruction title="Let the app registration use your subscription">
            <p>Open your subscription, then <b>Access control (IAM)</b>. Choose <b>Add</b>, then <b>Add role assignment</b>. Under <b>Privileged administrator roles</b>, pick <b>Contributor</b> and choose <b>Next</b>.</p>
            <p>The member is the app registration you made in step 2, so there is no user to create. Keep <b>User, group, or service principal</b>, choose <b>Select members</b> and type the name you gave it: Azure lists it only when you search for it. Select it, then choose <b>Review + assign</b>. It can take a few minutes to work.</p>
            <LinkButton api={api} link="azure-subscriptions" runner={runner}>Open the subscriptions page</LinkButton>
            <TextField label="Subscription ID" {...azureId("subscriptionId")} />
            <Help question="Can't find it among the members?">
              <p>Type the whole name of the app registration: deployer, unless you chose another one, which works just as well. Azure shows people and groups at first, and applications only once you search for them.</p>
              <p><b>Still not there?</b> The app registration may be in another directory than the subscription. Its <b>Directory (tenant) ID</b> has to be the one that the subscription belongs to.</p>
              <p><b>Can't choose Add role assignment?</b> Only somebody who may give out roles can do this, such as an Owner of the subscription. Ask them to do this step.</p>
            </Help>
            <Help question="Why Contributor, and can I limit it?">
              <p>The app makes a resource group for each deployment and everything in it, which needs this role for the whole subscription. It can't let other people in: that takes the role Owner, which you should not give it.</p>
              <p>To keep the app away from everything else you have, create a subscription only for the Deployer. That costs nothing by itself.</p>
            </Help>
          </Instruction>
        </ol>
      )}

      {target === "gcp" && (
        <>
          <Tabs of={GOOGLE_TABS} id="gcp" value={googleKind} onChange={(kind) => { setGoogleKind(kind); setErrors({}); }} />
          <Help question="Key file or not?">
            <p><b>Key file:</b> Fewer steps. Google blocks it by default in organizations created since May 2024, and the file opens your project for anybody who gets a copy of it.</p>
            <p><b>Without a key file:</b> Works in those organizations too, and is what Google recommends. The app makes a key of its own that never leaves {info?.edition === "server" ? "this Deployer" : "this computer"}, and you tell Google to trust it.</p>
          </Help>
          <div role="tabpanel" id="gcp-panel" aria-labelledby={`gcp-tab-${googleKind}`}>
            <ol className="instructions">
              <Instruction title="Choose a project, or create one">
                <p>Everything the app makes goes into one Google Cloud project: the one the service account below belongs to. Choose a project with billing turned on, or create one for this server and link a billing account to it. If you are new there, create an account first.</p>
                <LinkButton api={api} link="gcp-new-project" runner={runner}>Create a project</LinkButton>{" "}
                <LinkButton api={api} link="gcp-signup" runner={runner}>Create an account</LinkButton>
              </Instruction>
              <Instruction title="Turn on Compute Engine">
                <p>Check that your project is selected at the top of the page, then choose <b>Enable</b>. It can take a minute.</p>
                <LinkButton api={api} link="gcp-compute-api" runner={runner}>Open the Compute Engine API page</LinkButton>
                {googleKind === "pool" && (
                  <>
                    <p>Then turn on the services for signing in, in the same project.</p>
                    <LinkButton api={api} link="gcp-sign-in-apis" runner={runner}>Turn on the services for signing in</LinkButton>
                  </>
                )}
              </Instruction>
              <Instruction title="Create a service account">
                <p>Choose <b>Create service account</b>, name it deployer, and give it the role <b>Compute Admin</b>. To let the app create the address record for you, add the role <b>DNS Administrator</b>.</p>
                <LinkButton api={api} link="gcp-service-accounts" runner={runner}>Open the service accounts page</LinkButton>
                {googleKind === "pool" && (
                  <TextField
                    label="Email of the service account" placeholder="deployer@my-project.iam.gserviceaccount.com" value={google.serviceAccount} error={errors.serviceAccount}
                    onChange={(serviceAccount) => setGoogle((g) => ({ ...g, serviceAccount }))}
                  />
                )}
              </Instruction>
              {googleKind === "file" ? (
                <Instruction title="Download its key and choose the file here">
                  <p>Open the service account, choose <b>Keys</b>, <b>Add key</b>, <b>Create new key</b>, then <b>JSON</b>. Your browser downloads a file.</p>
                  <FileField label="Key file" fileName={file?.name ?? null} error={errors.file ?? errors.keyFileRef} onPick={() => pick("gcp-key")} disabled={busy} />
                  <Help question="What if Google won't create a key?">
                    <p>Many organizations block keys for service accounts. Choose <b>Without a key file</b> at the top of this page.</p>
                    <p>The file has to be the JSON kind. P12 files, API keys and OAuth clients don't work here.</p>
                    <p><b>Lost the file?</b> Google can't show it again. Create a new key, and delete the old one when nothing uses it.</p>
                  </Help>
                </Instruction>
              ) : (
                <>
                  <Instruction title="Download the app's public key">
                    <p>Google needs it in the next step. There is nothing secret in this file.</p>
                    <Button onClick={() => void downloadKey()} disabled={busy}>{downloaded ? "Download it again" : "Download the public key"}</Button>
                    {downloaded && <p role="status">{downloaded} is with your downloads.</p>}
                  </Instruction>
                  <Instruction title="Create an identity pool">
                    <p>Choose <b>Create pool</b> and name it deployer. Add a provider of the kind <b>OpenID Connect (OIDC)</b>, name it deployer as well, and enter this issuer:</p>
                    <dl className="copy-list"><CopyRow api={api} runner={runner} label="Issuer" value={GOOGLE_ISSUER} /></dl>
                    <p>Under <b>JWK file</b>, upload the file you just downloaded. Keep <b>Default audience</b>, and copy the address that stands there. In the next part, enter <b>assertion.sub</b> next to <b>google.subject</b>, then save.</p>
                    <LinkButton api={api} link="gcp-identity-pools" runner={runner}>Open the identity pools page</LinkButton>
                    <TextField
                      label="Default audience" placeholder="https://iam.googleapis.com/projects/…/providers/deployer" value={google.identityProvider} error={errors.identityProvider}
                      onChange={(identityProvider) => setGoogle((g) => ({ ...g, identityProvider }))}
                    />
                    <Help question="What is an identity pool?">
                      <p>A list of those who may sign in to your project without an account at Google. This one has a single entry: whoever holds the other half of the key you downloaded, which is only this app.</p>
                      <p><b>You have such a pool already?</b> Each Deployer, and each deployment that you connect on its own, has a key of its own. Add a second provider to the same pool for it. A new JWK file in the old provider would lock out the key that is there.</p>
                      <p><b>Can't create one?</b> You need the role IAM Workload Identity Pool Admin. Ask the administrator of your Google Cloud organization.</p>
                    </Help>
                  </Instruction>
                  <Instruction title="Let the pool use the service account">
                    <p>Open the pool, choose <b>Grant access</b>, then <b>Grant access using service account impersonation</b>. Pick the service account from above. Under the identities that may use it, choose <b>subject</b> and enter <b>{GOOGLE_SUBJECT}</b>. Save, and close the window that offers you a configuration file: the app doesn't need it.</p>
                    <p className="muted">It can take a few minutes to work.</p>
                  </Instruction>
                </>
              )}
            </ol>
          </div>
        </>
      )}

      {target === "server" && (
        <>
          <Panel>
            <h2>What the server needs</h2>
            <ul className="plain-list">
              <li>A recent Ubuntu or Debian with at least {view.about.memoryGb} GB of memory</li>
              <li>An address the internet can reach, with ports 80 and 443 open and not used by another website</li>
              <li>The root user, or an administrator who is not asked for a password again</li>
            </ul>
          </Panel>
          <div className="field-row">
            <TextField label="Server address" hint="An IP address or a host name" placeholder="203.0.113.10" value={server.host} error={errors.host} onChange={(host) => setServer({ ...server, host })} />
            <TextField label="Port" hint="Usually 22" inputMode="numeric" value={server.port} error={errors.port} onChange={(port) => setServer({ ...server, port })} />
          </div>
          <TextField label="User name" value={server.user} error={errors.user} onChange={(user) => setServer({ ...server, user })} />
          <RadioCards
            legend="How you sign in" value={auth} dense
            onChange={(kind) => { setAuth(kind); setErrors({}); }}
            choices={[{ value: "password", title: "Password" }, { value: "keyFile", title: "Private key file" }]}
          />
          <Help question="Where do I find these?">
            <p>Your hosting company shows the address, the user name and the password or key on the server's page, or sent them when you ordered it. If somebody else runs the server, ask them.</p>
            <p><b>User name:</b> Often root. Some companies use another one, such as ubuntu, debian or admin.</p>
            <p><b>Password or key file:</b> Use the one you sign in to the server with now. A key comes as two files: choose the private one, without .pub at the end of its name.</p>
          </Help>
          {auth === "password" ? (
            <TextField label="Password" hint="Used once and never saved." {...secret("password")} />
          ) : (
            <>
              <FileField label="Private key file" fileName={file?.name ?? null} error={errors.file ?? errors.keyFileRef} onPick={() => pick("ssh-key")} disabled={busy} />
              <TextField label="Passphrase" hint="Only if the key file has one. Used once and never saved." {...secret("passphrase")} />
            </>
          )}
        </>
      )}

      {target !== "server" && (
        <Checkbox
          label={say("Remember on this computer")} checked={remember} onChange={setRemember} disabled={!info?.canRemember}
          hint={info && !info.canRemember
            ? "This computer has no protected place to keep sign-in details, so the app asks for them each time you open it."
            : info?.edition === "server"
              ? "Kept encrypted, and offered for your next server. If you leave this off, they are forgotten when the Deployer restarts. Either way, every administrator can use them here."
              : target === "gcp" && googleKind === "pool"
                ? "Kept encrypted, and offered for your next server. If you leave this off, the app forgets its key when you close it. You then need to give Google a new one before the next change."
                : "Kept encrypted, and offered for your next server. If you leave this off, the app asks again the next time you open it and make a change."}
        />
      )}
    </>
  );

  return (
    <Page
      key="form" title={TITLES[target]} error={runner.error} back={back}
      lead={target === "server"
        ? "The app signs in once with your details, then adds a key of its own for later."
        : `The app needs permission to create a server in your ${TARGETS[target].account}.`}
      primary={{ label: busy ? "Connecting…" : "Connect", onClick: () => void connect(), disabled: busy || saved.loading }}
    >
      {saved.loading ? <p className="muted" role="status">Looking for saved keys…</p> : (
        <>
          {target !== "server" && <SavedKeyChoice saved={saved} account={TARGETS[target].account} disabled={busy} />}
          {saved.from === null && fields}
          {target !== "server" && <ReplaceEverywhere saved={saved} />}
        </>
      )}
    </Page>
  );
}

const AWS_TABS = [["keys", "Access key"], ["profile", "Profile on this computer"]] as const;
const GOOGLE_TABS = [["file", "Key file"], ["pool", "Without a key file"]] as const;

function Tabs<T extends string>({ of, id, value, onChange }: { of: readonly (readonly [T, string])[]; id: string; value: T; onChange: (value: T) => void }) {
  const move = (event: KeyboardEvent) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    // There are two.
    const next = of.find(([tab]) => tab !== value)![0];
    onChange(next);
    document.getElementById(`${id}-tab-${next}`)?.focus();
  };
  return (
    <div role="tablist" aria-label="How to connect" className="tabs" onKeyDown={move}>
      {of.map(([tab, label]) => (
        <button
          key={tab} type="button" role="tab" id={`${id}-tab-${tab}`} aria-selected={value === tab} aria-controls={`${id}-panel`}
          tabIndex={value === tab ? 0 : -1} onClick={() => onChange(tab)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
