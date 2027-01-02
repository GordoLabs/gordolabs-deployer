// The settings checks. They mirror terraform/modules/bootstrap/variables.tf and the server's
// own reading of the oidc and workos settings (src/auth/auth-config.ts): a value either one refuses
// would otherwise fail only after the machine has been paid for.
import { answerField, DATABASE_PASSWORD, EMAIL_PASSWORD, STORAGE_SECRET, type DatabaseSettings, type EmailSettings, type FieldErrors, type SettingsInput, type StorageSettings } from "../shared/contract";
import { isMailManager, SES_REGIONS } from "../shared/email";
import { envFor, productOf } from "../products";
import type { DeploymentRecord } from "../shared/internal";
import { isNetwork } from "../shared/networks";
import { inZone } from "./common";

const DOMAIN = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;
const IMAGE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/;
const NAME = /^[a-z]([-a-z0-9]*[a-z0-9])?$/;
const SLUG = /^[a-z0-9][a-z0-9.-]*$/;
/** Azure has capitals and underscores in its sizes. */
const SIZE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

function domainError(domain: string): string | null {
  if (!domain) return "Enter the web address people will open, such as docs.example.com.";
  if (/[:/]/.test(domain)) return "Enter only the name, such as docs.example.com, without https:// or anything after a slash.";
  if (/[A-Z]/.test(domain)) return "Use lower-case letters only.";
  if (domain.length > 253 || domain.split(".").some((label) => label.length > 63) || !DOMAIN.test(domain)) {
    return "This is not a complete web address. It should look like docs.example.com.";
  }
  return null;
}

/** Limits of the server's env file, which wraps each value in single quotes. */
function envError(value: string): string | null {
  if (/['\r\n]/.test(value)) return "This may not contain a single quote (') or a line break.";
  if (value.endsWith("\\")) return "This may not end with a backslash (\\).";
  return null;
}

function issuerError(issuer: string): string | null {
  const message = "Enter your sign-in provider's address, starting with https://.";
  let url: URL;
  try {
    url = new URL(issuer);
  } catch {
    return message;
  }
  if (url.protocol !== "https:" || /\s/.test(issuer)) return message;
  if (url.username || url.password || /[?#]/.test(issuer)) return "Enter the address without a user name, a ? or a #.";
  // The server refuses any other Microsoft address: only a tenant's own ID matches the tokens.
  if (url.hostname === "login.microsoftonline.com" && !/^\/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\/v2\.0$/i.test(url.pathname)) {
    return "Enter the directory (tenant) ID from Microsoft Entra ID. It looks like 00000000-0000-0000-0000-000000000000.";
  }
  if (!url.hostname.includes(".")) return "Enter the whole address, such as id.example.com.";
  return envError(issuer);
}

function clientIdError(clientId: string): string | null {
  if (!clientId) return "Enter the client ID your sign-in provider gave you.";
  if (Array.from(clientId).length > 255 || /\s/.test(clientId) || CONTROL.test(clientId)) {
    return "A client ID has no spaces and is at most 255 characters.";
  }
  return envError(clientId);
}

function organizationError(id: string): string | null {
  return id === "" || /^org_[A-Za-z0-9]{1,128}$/.test(id) ? null : "A WorkOS organization ID starts with org_. Leave this empty to invite people yourself.";
}

function authkitError(domain: string): string | null {
  return domain === "" || DOMAIN.test(domain) ? null : "Enter only the name, such as example.authkit.app, without https://.";
}

function oidcNameError(name: string): string | null {
  if (Array.from(name.trim()).length > 60 || CONTROL.test(name)) return "Use at most 60 characters, on one line.";
  return envError(name);
}

function secretError(secret: string): string | null {
  if (secret && !secret.trim()) return "Enter the client secret, or leave this empty.";
  return envError(secret);
}

/** As DraftMesh reads it: an address, or a name with the address in angle brackets. */
function fromError(from: string): string | null {
  const address = /^[^<>]*<([^<>]*)>$/.exec(from)?.[1] ?? from;
  if (from.length > 320 || CONTROL.test(from) || !/^[^\s@<>,;:"()[\]\\]+@([a-z0-9-]+\.)+[a-z]{2,}$/i.test(address)) {
    return "Enter an email address, such as docs@example.com, or a name with it: Docs <docs@example.com>.";
  }
  return envError(from);
}

function emailErrors(email: EmailSettings, password: string | undefined): Record<string, string | null> {
  const ses = email.kind === "ses";
  const mailManager = ses && isMailManager(email.username);
  const spaced = /\s/.test(email.username) || CONTROL.test(email.username) || email.username.length > 255;
  return {
    emailRegion: ses && !SES_REGIONS.some(({ value }) => value === email.region) ? "Choose the region you use Amazon SES in." : null,
    emailEndpoint: mailManager && !/^([a-z0-9-]+\.)+mail-manager-smtp\.amazonaws\.com$/.test(email.endpoint ?? "")
      ? "Enter the SMTP endpoint that AWS shows next to this user name. It ends in mail-manager-smtp.amazonaws.com." : null,
    emailHost: ses || (email.host.length <= 253 && DOMAIN.test(email.host)) ? null : "Enter only the server's name, such as smtp.example.com.",
    emailPort: ses || (Number.isInteger(email.port) && email.port >= 1 && email.port <= 65535) ? null : "Enter a port from 1 to 65535.",
    emailUsername: ses && !/^([A-Z0-9]{16,128}|inp-[a-z0-9]{1,100})$/.test(email.username)
      ? "Enter the SMTP user name from Amazon SES. It starts with inp-, or has only capital letters and digits."
      : spaced ? "A user name has no spaces and is at most 255 characters." : envError(email.username),
    emailFrom: fromError(email.from),
    [answerField(EMAIL_PASSWORD)]: !password ? null
      : ses && !mailManager && /^[A-Za-z0-9/+]{40}$/.test(password) ? "This looks like an AWS secret access key. Amazon SES has a password of its own: create SMTP credentials there."
        : /\s/.test(password) ? "This password may not contain spaces." : envError(password),
  };
}

const HOST = /^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$/;
/** What a user name, a database or a key may be: one word that the server's env file takes. */
const wordError = (value: string, missing: string): string | null =>
  value === "" ? missing : /\s/.test(value) || CONTROL.test(value) || value.length > 255 ? "Use at most 255 characters, without spaces." : envError(value);
/** From inside a container, this leads to the container. */
const isLocal = (host: string): boolean => /^(localhost|127(\.\d+){3}|0\.0\.0\.0)$/i.test(host);
const LOCAL = "This leads to the product itself. Enter a name or an address that the server reaches the other one at.";

const diskError = (gb: number): string | null => (Number.isInteger(gb) && gb >= 10 && gb <= 1000 ? null : "Enter a whole number of GB from 10 to 1000.");

function databaseErrors(database: DatabaseSettings, password: string | undefined): Record<string, string | null> {
  if (database.kind === "managed") return { databaseSize: SIZE.test(database.size) ? null : "Choose a size for the database." };
  if (database.kind === "dynamodb") return {};
  if (database.kind === "machine") {
    return {
      databaseSize: SIZE.test(database.size) ? null : "Choose a size for the data server.",
      databaseDisk: diskError(database.diskGb),
    };
  }
  // The rest depends on the other deployment, which the manager knows.
  if (database.kind === "shared") return { database: database.from ? null : "Choose a data server." };
  const { host, port, name, username } = database;
  return {
    databaseHost: !HOST.test(host) || host.length > 253 ? "Enter only the server's name or address, such as db.example.com or 10.0.0.5." : isLocal(host) ? LOCAL : null,
    databasePort: Number.isInteger(port) && port >= 1 && port <= 65535 ? null : "Enter a port from 1 to 65535.",
    databaseName: name !== "" && !/^[A-Za-z0-9_-]{1,63}$/.test(name) ? "Use only letters, digits, dashes and underscores." : name === "" ? "Enter the name of the database." : null,
    databaseUsername: wordError(username, "Enter the user name that the product signs in to the database with."),
    [answerField(DATABASE_PASSWORD)]: password ? wordError(password, "") : null,
  };
}

function endpointError(endpoint: string): string | null {
  const message = "Enter the address of the storage, such as https://s3.example.com, with nothing after it.";
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return message;
  }
  if (!/^https?:$/.test(url.protocol) || url.origin !== endpoint || !HOST.test(url.hostname)) return message;
  return isLocal(url.hostname) ? LOCAL : null;
}

function storageErrors(storage: StorageSettings, secret: string | undefined): Record<string, string | null> {
  if (storage.kind === "managed") return {};
  return {
    storageEndpoint: endpointError(storage.endpoint),
    storageRegion: SLUG.test(storage.region) ? null : "Enter the region, such as us-east-1.",
    storageBucket: /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(storage.bucket) ? null : "Enter the name of the bucket: 3 to 63 small letters, digits, dots and dashes.",
    storageAccessKeyId: wordError(storage.accessKeyId, "Enter the access key ID."),
    [answerField(STORAGE_SECRET)]: secret ? wordError(secret, "") : null,
  };
}

/** Drops the fields with nothing wrong. */
function collect(checks: Record<string, string | null>): FieldErrors {
  return Object.fromEntries(Object.entries(checks).filter((e): e is [string, string] => e[1] !== null));
}

/** The checks for every target. */
export function validateShared(s: SettingsInput): FieldErrors {
  const { signIn, image } = s;
  const oidc = signIn.kind === "oidc";
  const workos = signIn.kind === "workos";
  return collect({
    ...(s.email ? emailErrors(s.email, s.secretAnswers?.[EMAIL_PASSWORD]) : {}),
    ...(s.database ? databaseErrors(s.database, s.secretAnswers?.[DATABASE_PASSWORD]) : {}),
    ...(s.storage ? storageErrors(s.storage, s.secretAnswers?.[STORAGE_SECRET]) : {}),
    domain: domainError(s.domain),
    // Two owners of one record would undo each other.
    dnsHost: s.dnsHost && s.dnsZone
      ? "Choose one place where the app creates the address record."
      : s.dnsHost && s.domain !== "" && !inZone(s.domain, s.dnsHost.zone.name)
        ? `${s.dnsHost.zone.name} cannot hold ${s.domain}. Choose the domain your address ends with.`
        : s.dnsHost?.proxied && s.dnsHost.provider !== "cloudflare"
          ? "Only Cloudflare can put its proxy in front of the site."
          : null,
    image:
      image.kind === "custom" && !IMAGE.test(image.image)
        ? "Enter a container image name, such as registry.example.com/draftmesh:1.2.3."
        : null,
    issuer: oidc ? issuerError(signIn.issuer) : null,
    clientId: oidc || workos ? clientIdError(signIn.clientId) : null,
    oidcName: oidc || workos ? oidcNameError(signIn.name) : null,
    organizationId: workos ? organizationError(signIn.organizationId) : null,
    authkitDomain: workos ? authkitError(signIn.authkitDomain) : null,
    clientSecret:
      s.clientSecret === undefined ? null
        : oidc ? secretError(s.clientSecret)
          : workos && /\s/.test(s.clientSecret) ? "An API key has no spaces." : workos ? envError(s.clientSecret) : null,
  });
}

/** The checks for the targets that create a machine. */
export function validateCloud(s: SettingsInput): FieldErrors {
  return collect({
    name:
      s.name.length <= 40 && NAME.test(s.name)
        ? null
        : "Use 1 to 40 lower-case letters, digits and dashes. Start with a letter, and do not end with a dash.",
    region: SLUG.test(s.region) ? null : "Choose a region.",
    size: SIZE.test(s.size) ? null : "Choose a size.",
    diskGb:
      diskError(s.diskGb),
  });
}

/** `max` and `allowed`: what the provider takes in a name. */
export function projectError(project: SettingsInput["project"], max: number, allowed?: RegExp): FieldErrors {
  if (!project) return {};
  const { name } = project;
  if (!name.trim()) return { project: "Enter a name for the new project." };
  if (Array.from(name).length > max || CONTROL.test(name)) return { project: `Use at most ${max} characters, on one line.` };
  return allowed && !allowed.test(name) ? { project: "Use only letters, digits, spaces and these characters: + - = . _ : / @" } : {};
}

/** For a provider whose zone value is the domain name itself. */
export function zoneNameError(domain: string, zone: string): FieldErrors {
  return zone === "" || inZone(domain, zone)
    ? {}
    : { dnsZone: `${zone} cannot hold ${domain || "this address"}. Choose the domain your address ends with.` };
}

/** For a Deployer: who may open its pages. */
export function networksError(networks: string[]): string | null {
  const wrong = networks.find((network) => !isNetwork(network));
  return wrong === undefined ? null : `"${wrong}" is not an address range. Enter one like 203.0.113.0/24, or a single address.`;
}

/** The server's settings beyond the ones Terraform sets itself. Holds the client secret or API key, and passwords. */
export const extraEnv = (
  record: Pick<DeploymentRecord, "product" | "definition" | "settings" | "repository" | "branch"> & Partial<Pick<DeploymentRecord, "sharedData">>, clientSecret: string | undefined, secretAnswers: Record<string, string> = {},
): Record<string, string> =>
  envFor(productOf(record), record, clientSecret, secretAnswers);
