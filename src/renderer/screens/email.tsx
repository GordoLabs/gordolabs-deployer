import { useState, type ReactNode } from "react";
import { answerField, EMAIL_PASSWORD } from "../../shared/contract";
import type { DeployerApi, DeploymentView, EmailSettings, FieldErrors, SettingsInput, TargetId } from "../../shared/contract";
import { accountOf, isMailManager, SES_REGIONS } from "../../shared/email";
import { whatOf } from "../steps";
import { Help, LinkButton, Panel, RadioCards, SelectField, TextField, type Runner } from "../ui";
import { Instruction } from "./connect";

type Ses = Extract<EmailSettings, { kind: "ses" }>;
type Smtp = Extract<EmailSettings, { kind: "smtp" }>;
const NO_SES: Ses = { kind: "ses", region: "us-east-1", username: "", from: "" };
const NO_SMTP: Smtp = { kind: "smtp", host: "", port: 587, security: "starttls", username: "", from: "" };

export function trimEmail(email: EmailSettings | null): EmailSettings | null {
  if (!email) return null;
  const username = email.username.trim();
  const from = email.from.trim();
  if (email.kind === "smtp") return { ...email, username, from, host: email.host.trim().toLowerCase() };
  const { endpoint = "", ...ses } = email;
  return { ...ses, username, from, ...(isMailManager(username) ? { endpoint: endpoint.trim().toLowerCase() } : {}) };
}

/** Which kind works depends on the ports the server's cloud leaves open. */
const SES_KIND: Record<TargetId, ReactNode> = {
  digitalocean: <>For a server at DigitalOcean, choose <b>IAM user</b>. The Mail Manager kind needs a port that DigitalOcean blocks.</>,
  aws: <>Both work from a server at AWS. AWS recommends <b>Mail Manager</b>.</>,
  azure: <>Both work from a server at Azure. AWS recommends <b>Mail Manager</b>.</>,
  gcp: <>Both work from a server at Google Cloud. AWS recommends <b>Mail Manager</b>.</>,
  server: <>If you are not sure, choose <b>IAM user</b>. The Mail Manager kind needs port 587, which some hosting companies block.</>,
};

function SesHelp({ target, open }: { target: TargetId; open: boolean }) {
  return (
    <Help question="Which credentials do I need?" open={open}>
      <p>Amazon SES has two kinds of SMTP credentials. {SES_KIND[target]}</p>
      <p><b>IAM user:</b> On the SMTP settings page, choose <b>Create SMTP credentials</b>, and the IAM user kind if AWS asks. Keep the suggested name, choose <b>Create user</b> and download the .csv file. The user name has only capital letters and digits.</p>
      <p><b>Mail Manager:</b> Choose it after <b>Create SMTP credentials</b>, wait until its status is Active, and download the .csv file. The user name starts with inp-, and there is an SMTP endpoint to enter too.</p>
      <p><b>AWS access keys don't work here.</b> They are for programs that call Amazon's own interface. The server sends through a mail server instead, which wants an SMTP password. An access key ID can look just like an SMTP user name, but its secret access key is not the password.</p>
      <p><b>Lost the password?</b> AWS can't show it again. Create new credentials, and delete the old ones when nothing uses them.</p>
    </Help>
  );
}

export function EmailChoice({ api, runner, view, form, edit, errors }: {
  api: DeployerApi; runner: Runner; view: DeploymentView; form: SettingsInput; errors: FieldErrors; edit: (part: Partial<SettingsInput>) => void;
}) {
  const { email } = form;
  const { Name } = whatOf(view);
  const { required = false, purpose = null } = view.about.email ?? {};
  const saved = view.settings.email;
  // What was typed for one service is still there after a look at the other.
  const [ses, setSes] = useState(email?.kind === "ses" ? email : saved?.kind === "ses" ? saved : NO_SES);
  const [smtp, setSmtp] = useState(email?.kind === "smtp" ? email : saved?.kind === "smtp" ? saved : NO_SMTP);
  const change = (next: Ses | Smtp) => {
    if (next.kind === "ses") setSes(next);
    else setSmtp(next);
    edit({ email: next });
  };
  const setPassword = (value: string) => {
    const { [EMAIL_PASSWORD]: _old, ...others } = form.secretAnswers ?? {};
    edit({ secretAnswers: value === "" ? others : { ...others, [EMAIL_PASSWORD]: value } });
  };
  const kept = view.answered.includes(EMAIL_PASSWORD) && accountOf(saved) === accountOf(trimEmail(email));
  const account = (value: Ses | Smtp, hint: string) => (
    <>
      <TextField label={value.kind === "ses" ? "SMTP user name" : "User name (optional)"} value={value.username} error={errors.emailUsername} onChange={(username) => change({ ...value, username })} />
      {value.kind === "ses" && isMailManager(value.username) && (
        <>
          <TextField
            label="SMTP endpoint" placeholder="example.mail-manager-smtp.amazonaws.com" value={value.endpoint ?? ""} error={errors.emailEndpoint}
            hint="AWS shows it next to the user name, and it is in the .csv file." onChange={(endpoint) => change({ ...value, endpoint })}
          />
          {view.target === "digitalocean" && (
            <p>DigitalOcean blocks the ports that a user name starting with inp- needs. For a server there, create SMTP credentials with an IAM user instead.</p>
          )}
        </>
      )}
      <TextField
        label={value.kind === "ses" ? "SMTP password" : "Password"} secret value={form.secretAnswers?.[EMAIL_PASSWORD] ?? ""} error={errors[answerField(EMAIL_PASSWORD)]}
        hint={kept ? "A password is saved. Leave this empty to keep it." : hint} onChange={setPassword}
      />
    </>
  );
  const from = (value: Ses | Smtp, hint: string) => (
    <TextField label="Send from" placeholder="Docs <docs@example.com>" value={value.from} error={errors.emailFrom} hint={hint} onChange={(text) => change({ ...value, from: text })} />
  );
  return (
    <>
      <RadioCards
        legend="Email" value={email?.kind ?? "none"} error={errors.email}
        hint={[purpose, required && `${Name} does not work without email.`].filter(Boolean).join(" ") || undefined}
        onChange={(kind) => {
          // A password typed for one service is never sent to another.
          setPassword("");
          edit({ email: kind === "ses" ? ses : kind === "smtp" ? smtp : null });
        }}
        choices={[
          ...(required ? [] : [{ value: "none" as const, title: "No email", text: `${Name} works without it. You can set this up later.` }]),
          { value: "ses", title: "Amazon SES", text: "Sends through your AWS account, wherever the server is." },
          { value: "smtp", title: "Another mail service", text: "Any service that gives you an SMTP server, or your organization's own." },
        ]}
      />
      <Help question="Which mail service should I choose?">
        <p><b>You have one already:</b> Use it. Many organizations send through a service such as Postmark, Mailgun or SendGrid, or have a mail server of their own. Choose <b>Another mail service</b>.</p>
        <p><b>You have an AWS account:</b> Amazon SES costs little, and the steps are shown here. AWS has to approve a new account before it can send to everyone, which can take a few days.</p>
        {!required && <p><b>You are only trying things out:</b> Choose <b>No email</b>, and set it up when more people start to use it.</p>}
      </Help>
      {email?.kind === "ses" && (
        <Panel title="Your Amazon SES account">
          <LinkButton api={api} link="ses-guide" runner={runner}>Read the Amazon SES docs</LinkButton>
          <ol className="instructions">
            <Instruction title="Verify your domain">
              <p>Choose the region first: Amazon SES keeps everything apart by region. Then add your domain there as an identity, and add the DNS records it shows you.</p>
              <SelectField label="Region" value={email.region} error={errors.emailRegion} choices={[...SES_REGIONS]} onChange={(region) => change({ ...email, region })} />
              <LinkButton api={api} link="ses-identities" runner={runner}>Open the identities page</LinkButton>
              {from(email, "An address at the domain you verified. It needs no mailbox.")}
            </Instruction>
            <Instruction title="Create SMTP credentials">
              <p>On the SMTP settings page, in the same region, create SMTP credentials. AWS shows the password only once.</p>
              <LinkButton api={api} link="ses-smtp" runner={runner}>Open the SMTP settings page</LinkButton>
              <SesHelp target={view.target} open={Boolean(errors.emailUsername || errors[answerField(EMAIL_PASSWORD)])} />
              {account(email, "The one AWS made with this user name, not an AWS secret access key.")}
            </Instruction>
            <Instruction title="Ask AWS for production access">
              <p>A new account can only send to addresses you have verified, so other people would get no email. Ask for production access on the account page. AWS gives a first answer within 96 hours.</p>
              <LinkButton api={api} link="ses-account" runner={runner}>Open the account page</LinkButton>
            </Instruction>
          </ol>
        </Panel>
      )}
      {email?.kind === "smtp" && (
        <Panel title="Your mail service">
          <Help question="Where do I find these?">
            <p>Look for <b>SMTP</b> in your mail service's settings or help pages. It lists the server, the port, and a user name and password. The password is often one made for SMTP, or an API key, not the one you sign in with.</p>
            <p>For Amazon SES, choose <b>Amazon SES</b> above instead: the app then knows the server and the port.</p>
          </Help>
          {view.target === "digitalocean" && (
            <p>DigitalOcean blocks the ports 25, 465 and 587. Use another one that your service offers, often 2525.</p>
          )}
          <TextField label="SMTP server" placeholder="smtp.example.com" value={email.host} error={errors.emailHost} onChange={(host) => change({ ...email, host })} />
          <TextField
            label="Port" type="number" min={1} value={Number.isNaN(email.port) ? "" : String(email.port)} error={errors.emailPort}
            onChange={(text) => change({ ...email, port: text === "" ? Number.NaN : Number(text) })}
          />
          <SelectField
            label="Encryption" value={email.security} error={undefined}
            choices={[{ value: "starttls", label: "STARTTLS (usual with 587 and 2525)" }, { value: "tls", label: "TLS from the start (usual with 465)" }]}
            onChange={(security) => change({ ...email, security: security === "tls" ? "tls" : "starttls" })}
          />
          {account(email, "Leave both empty if the server wants no sign-in.")}
          {from(email, "The service must let you send as this address.")}
        </Panel>
      )}
    </>
  );
}
