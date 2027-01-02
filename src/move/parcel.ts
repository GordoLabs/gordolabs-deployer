// What one Deployer hands to another, and the checks on it. The server that opens a parcel runs Terraform with what
// is in it, beside the keys to everything else. So nothing in here is taken on trust, not even from an owner's own app:
// a configuration may only be made of files that this repository has published, and a state may only name the
// providers that these use, because Terraform downloads and runs whichever ones a state names.
import { createHash } from "node:crypto";
import { DNS_PROVIDER_IDS, ENVIRONMENTS, TARGET_IDS, type TargetId } from "../shared/contract";
import { DeployError, type DeploymentFiles, type DeploymentRecord, type DeploymentSecrets } from "../shared/internal";
import { parseRepository } from "../engine/source";
import { DATA_SHARES } from "../shared/data-services";
import { publicKeyLine } from "../engine/ssh-key";
import { parseSettings } from "../main/ipc";
import { isBuiltIn, parseProduct } from "../products";
import { isNetwork } from "../shared/networks";
import KNOWN from "./known-templates.json";

/** A state is a few hundred KB at most. Sealed and written as base64, a parcel is a third larger. */
export const PARCEL_LIMIT = 6 * 1024 * 1024;

/** Without the keys to the cloud account and to the DNS providers: those are entered again. */
export type CarriedSecrets = Pick<DeploymentSecrets, "oidcClientSecret" | "answers" | "gitToken">;
export interface Parcel {
  format: 1;
  record: DeploymentRecord;
  files: DeploymentFiles;
  secrets: CarriedSecrets;
}

const PROVIDERS: Record<TargetId, string[]> = {
  digitalocean: ['provider["registry.terraform.io/digitalocean/digitalocean"]', 'provider["terraform.io/builtin/terraform"]'],
  // The second is part of Terraform, and keeps the password of a database.
  aws: ['provider["registry.terraform.io/hashicorp/aws"]', 'provider["terraform.io/builtin/terraform"]'],
  azure: ['provider["registry.terraform.io/hashicorp/azurerm"]', 'provider["terraform.io/builtin/terraform"]'],
  gcp: ['provider["registry.terraform.io/hashicorp/google"]', 'provider["terraform.io/builtin/terraform"]'],
  server: ['provider["terraform.io/builtin/terraform"]'],
};
/** Without these there is no configuration. The lock file keeps Terraform to the providers it names. */
const needed = (target: TargetId): string[] =>
  [`${target}/main.tf`, `${target}/variables.tf`, "modules/bootstrap/main.tf", ...(target === "server" ? [] : [`${target}/.terraform.lock.hcl`])];

const bad = (what: string): never => {
  throw new DeployError({ title: "This is not a deployment that can be moved here.", hint: "Update both Deployers to the newest version, then try again.", detail: what });
};
const unknownVersion = (): DeployError => new DeployError({
  title: "This server was set up with a version that the web Deployer does not know.",
  hint: "Update the web Deployer first. If that does not help, install an update for this server in the app, then move it.",
});

type Fields = Record<string, unknown>;
const isFields = (v: unknown): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v);
const fields = (v: unknown, what: string): Fields => (isFields(v) ? v : bad(what));
const text = (v: unknown, what: string, pattern: RegExp, max = 300): string => (typeof v === "string" && v.length <= max && pattern.test(v) ? v : bad(what));
const flag = (v: unknown, what: string): boolean => (typeof v === "boolean" ? v : bad(what));
const oneOf = <T extends string>(v: unknown, what: string, all: readonly T[]): T => (all.includes(v as T) ? v as T : bad(what));
const or = <T>(v: unknown, read: (v: unknown) => T): T | null => (v === null || v === undefined ? null : read(v));
const list = <T>(v: unknown, what: string, read: (v: unknown) => T): T[] => (Array.isArray(v) && v.length <= 100 ? v.map(read) : bad(what));

const LINE = /^[^\u0000-\u001f\u007f]*$/;
const NAME = /^[^\u0000-\u001f\u007f]+$/;
/** A host name or an address: nothing that a shell, a URL or Terraform reads as more than that. */
const HOST = /^[A-Za-z0-9]([A-Za-z0-9.:-]*[A-Za-z0-9])?$/;
const DOMAIN = /^[a-z0-9.-]+$/i;
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const network = (v: unknown): string => (typeof v === "string" && isNetwork(v) ? v : bad("network"));

function readRecord(value: unknown): DeploymentRecord {
  const r = fields(value, "record");
  if (r.version !== 1) bad("version");
  const target = oneOf(r.target, "target", TARGET_IDS);
  const product = text(r.product, "product", /^[a-z][a-z0-9-]*$/, 30);
  const definition = or(r.definition, parseProduct);
  if (isBuiltIn(product) ? definition !== null : definition?.id !== product) bad("definition");
  let settings: DeploymentRecord["settings"];
  try {
    const { clientSecret: _secret, secretAnswers: _answers, ...rest } = parseSettings(r.settings);
    settings = rest;
  } catch {
    return bad("settings");
  }
  const repository = text(r.repository, "repository", NAME);
  if (parseRepository(repository) !== repository) bad("repository");
  const zone = (v: unknown) => { const z = fields(v, "zone"); return { id: text(z.id, "zone", NAME), name: text(z.name, "zone", DOMAIN) }; };
  const place = (v: unknown) => { const p = fields(v, "address"); return { domain: text(p.domain, "address", DOMAIN), dnsZone: text(p.dnsZone, "address", LINE) }; };
  const outputs = fields(r.outputs, "outputs");
  const server = or(r.server, (v) => {
    const s = fields(v, "server");
    const port = s.port as number;
    if (!Number.isInteger(port) || port < 1 || port > 65535) bad("port");
    return { host: text(s.host, "host", HOST), port, user: text(s.user, "user", /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/, 64) };
  });
  const address = (v: Fields) => {
    const port = v.port as number;
    if (!Number.isInteger(port) || port < 1 || port > 65535) bad("data server");
    const network = Object.fromEntries(Object.entries(fields(v.network, "data server")).map(([key, value]) => [text(key, "data server", /^[a-z]{1,20}$/), text(value, "data server", /^[A-Za-z0-9][A-Za-z0-9-]*$/)]));
    return { host: text(v.host, "data server", HOST), port, network };
  };
  const number = (v: unknown): number => (Number.isInteger(v) && (v as number) >= 1 && (v as number) <= DATA_SHARES ? v as number : bad("data server"));
  const other = (v: unknown): string => text(v, "data server", ID);
  const share = or(r.share, (v) => {
    const s = fields(v, "data server");
    return {
      ...address(s),
      used: list(s.used, "data server", (v) => {
        const u = fields(v, "data server");
        return { slot: number(u.slot), id: other(u.id), name: text(u.name, "data server", LINE), gone: flag(u.gone, "data server") };
      }),
    };
  });
  const sharedData = or(r.sharedData, (v) => {
    const s = fields(v, "data server");
    return { ...address(s), from: other(s.from), name: text(s.name, "data server", LINE), slot: number(s.slot) };
  });
  if ((settings.database?.kind === "shared" ? settings.database.from : undefined) !== sharedData?.from) bad("data server");
  if ((target === "server") !== (server !== null)) bad("server");
  // Only something at rest moves: the rest of these say so.
  if (r.hasResources !== true || r.applied !== true || r.ready !== true || r.removing !== false || r.webCheck !== false) bad("not at rest");
  return {
    version: 1, id: text(r.id, "id", ID), product, definition, target, environment: or(r.environment, (v) => oneOf(v, "environment", ENVIRONMENTS)),
    // It only mattered while the deployment was set up.
    usage: null,
    createdAt: text(r.createdAt, "created", /^\d{4}-\d\d-\d\dT[\d:.]+Z$/), settings,
    accountLabel: or(r.accountLabel, (v) => text(v, "account", LINE)), accountId: or(r.accountId, (v) => text(v, "account", LINE)),
    releaseCommit: text(r.releaseCommit, "commit", /^([0-9a-f]{40}|[0-9a-f]{64})$/), repository, branch: text(r.branch, "branch", /^[A-Za-z0-9_][A-Za-z0-9_./-]*$/),
    ownSource: r.ownSource === undefined ? false : flag(r.ownSource, "repository"), privateRepository: flag(r.privateRepository, "repository"), hasResources: true, applied: true, everApplied: flag(r.everApplied, "applied"),
    deployedDns: or(r.deployedDns, place), attemptedDns: or(r.attemptedDns, (v) => list(v, "addresses", place)),
    dnsRecords: list(r.dnsRecords, "records", (v) => {
      const own = fields(v, "record");
      return {
        provider: oneOf(own.provider, "provider", DNS_PROVIDER_IDS), zone: zone(own.zone), domain: text(own.domain, "record", DOMAIN), ip: text(own.ip, "record", HOST),
        proxied: flag(own.proxied, "record"), written: flag(own.written, "record"),
      };
    }),
    dnsReplaces: null, dnsProxyAgreed: false, removing: false, off: null, restore: null, installFailed: false, installDue: null, ready: true,
    sshCidr: r.sshCidr === "" ? "" : network(r.sshCidr), webLimit: list(r.webLimit, "limit", network), webSelf: r.webSelf === "" ? "" : network(r.webSelf), webCheck: false,
    server, hostKey: or(r.hostKey, (v) => text(v, "host key", /^SHA256:[A-Za-z0-9+/=]+$/)),
    share, sharedData,
    outputs: { publicIp: text(outputs.publicIp, "address", HOST), url: `https://${settings.domain}` },
    move: null, takeover: null, bootKey: or(r.bootKey, (v) => text(v, "key", /^ssh-ed25519 [A-Za-z0-9+/=]+ draftmesh-deployer$/)),
  };
}

function readTemplates(value: unknown, target: TargetId): Record<string, string> {
  const given = fields(value, "configuration");
  const templates: Record<string, string> = {};
  for (const [path, content] of Object.entries(given)) {
    if (typeof content !== "string") return bad("configuration");
    const sums = Object.hasOwn(KNOWN, path) ? (KNOWN as Record<string, string[]>)[path]! : [];
    if (!(path.startsWith(`${target}/`) || path.startsWith("modules/")) || !sums.includes(createHash("sha256").update(content).digest("hex"))) throw unknownVersion();
    templates[path] = content;
  }
  for (const path of needed(target)) if (!Object.hasOwn(templates, path)) bad(`configuration: ${path}`);
  return templates;
}

function readState(value: unknown, target: TargetId): string {
  if (typeof value !== "string") return bad("state");
  let state: Fields;
  try {
    state = fields(JSON.parse(value), "state");
  } catch {
    return bad("state");
  }
  if (state.version !== 4 || !Array.isArray(state.resources) || state.resources.length === 0) bad("state");
  for (const resource of state.resources as unknown[]) if (!PROVIDERS[target].includes(fields(resource, "state").provider as string)) bad("state: provider");
  return value;
}

function readSecrets(value: unknown): CarriedSecrets {
  const { oidcClientSecret, answers, gitToken } = fields(value, "secrets");
  const secret = (v: unknown): string => (typeof v === "string" && v.length <= 16_000 && !v.includes("\0") ? v : bad("secrets"));
  return {
    ...(oidcClientSecret === undefined ? {} : { oidcClientSecret: secret(oidcClientSecret) }),
    ...(gitToken === undefined ? {} : { gitToken: secret(gitToken) }),
    ...(answers === undefined ? {} : {
      answers: Object.fromEntries(Object.entries(fields(answers, "secrets")).map(([id, v]) => [text(id, "secrets", /^[a-z][A-Za-z0-9]{0,39}$/), secret(v)])),
    }),
  };
}

/** Checks a parcel and takes only what it knows. Throws DeployError. */
export function readParcel(json: string): Parcel {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return bad("not JSON");
  }
  const parcel = fields(value, "parcel");
  if (parcel.format !== 1) bad("format");
  let record: DeploymentRecord;
  try {
    record = readRecord(parcel.record);
  } catch (error) {
    if (error instanceof DeployError) throw error;
    return bad("definition");
  }
  const files = fields(parcel.files, "files");
  const privateKey = text(files.privateKey, "key", /^-----BEGIN OPENSSH PRIVATE KEY-----\n[A-Za-z0-9+/=\n]+-----END OPENSSH PRIVATE KEY-----\n$/, 2000);
  try {
    publicKeyLine(privateKey);
  } catch {
    bad("key");
  }
  return { format: 1, record, files: { templates: readTemplates(files.templates, record.target), state: readState(files.state, record.target), privateKey }, secrets: readSecrets(parcel.secrets) };
}
