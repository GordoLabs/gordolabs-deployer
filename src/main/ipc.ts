// The calls the renderer may make: one table of argument validators, used by the preload script (for
// the method names) and by main (for the checks). Pure, because the preload script is sandboxed.
import {
  DATABASE_ENGINES, DNS_PROVIDER_IDS, ENVIRONMENTS, LINK_IDS, TARGET_IDS, USAGE,
  type Credentials, type DeployerApi, type DnsCredentials, type DnsHost, type FieldErrors, type Result, type SettingsInput, type Usage,
} from "../shared/contract";
import { APP_ORIGIN } from "./origin";

export type Calls = Omit<DeployerApi, "onChange" | "onRemoved">;
export type CallName = keyof Calls;

export const CHANGED = "deployer:changed";
export const REMOVED = "deployer:removed";
export const channelOf = (name: CallName): string => `deployer:${name}`;

class InvalidArgument extends Error {}

type Check<T> = (value: unknown) => T;
const invalid = (): never => {
  throw new InvalidArgument("Invalid request");
};

const str = (max: number, pattern?: RegExp): Check<string> => (v) =>
  typeof v === "string" && v.length <= max && !v.includes("\0") && (!pattern || pattern.test(v)) ? v : invalid();
const int = (min: number, max: number): Check<number> => (v) =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : invalid();
const num: Check<number> = (v) => (typeof v === "number" && Number.isFinite(v) ? v : invalid());
const bool: Check<boolean> = (v) => (typeof v === "boolean" ? v : invalid());
const oneOf = <T extends string>(...members: readonly T[]): Check<T> => (v) => (members.includes(v as T) ? (v as T) : invalid());
const optional = <T>(check: Check<T>): Check<T | undefined> => (v) => (v === undefined ? undefined : check(v));

type Shape = Record<string, Check<unknown>>;
type Parsed<S extends Shape> =
  { [K in keyof S as undefined extends ReturnType<S[K]> ? never : K]: ReturnType<S[K]> } &
  { [K in keyof S as undefined extends ReturnType<S[K]> ? K : never]?: ReturnType<S[K]> };

/** Exactly these keys. Rebuilds the object, so nothing unchecked travels on. */
const obj = <S extends Shape>(shape: S): Check<Parsed<S>> => (v) => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return invalid();
  if (Object.keys(v).some((key) => !Object.hasOwn(shape, key))) return invalid();
  const out: Record<string, unknown> = {};
  for (const [key, check] of Object.entries(shape)) {
    const value = check(Object.hasOwn(v, key) ? (v as Record<string, unknown>)[key] : undefined);
    if (value !== undefined) out[key] = value;
  }
  return out as Parsed<S>;
};

const record = <T>(max: number, key: RegExp, check: Check<T>): Check<Record<string, T>> => (v) => {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return invalid();
  const entries = Object.entries(v);
  return entries.length <= max && entries.every(([name]) => key.test(name)) ? Object.fromEntries(entries.map(([name, value]) => [name, check(value)])) : invalid();
};

const list = <T>(max: number, check: Check<T>): Check<T[]> => (v) => (Array.isArray(v) && v.length <= max ? v.map(check) : invalid());

/** The first alternative that fits. */
const any = <C extends Check<unknown>[]>(...checks: C): Check<ReturnType<C[number]>> => (v) => {
  for (const check of checks) {
    try {
      return check(v) as ReturnType<C[number]>;
    } catch (e) {
      if (!(e instanceof InvalidArgument)) throw e;
    }
  }
  return invalid();
};

const id = str(64, /^[a-z0-9][a-z0-9-]*$/);
const product = str(30, /^[a-z][a-z0-9-]*$/);
const question = /^[a-z][A-Za-z0-9]{0,39}$/;
const text = str(2000);
const secret = str(16_000);
const ref = str(64);

const credentials: Check<Credentials> = any(
  obj({ target: oneOf("digitalocean"), token: secret }),
  obj({ target: oneOf("aws"), kind: oneOf("keys"), accessKeyId: text, secretAccessKey: secret, sessionToken: optional(secret) }),
  obj({ target: oneOf("aws"), kind: oneOf("profile"), profile: str(200) }),
  obj({ target: oneOf("azure"), tenantId: text, clientId: text, clientSecret: secret, subscriptionId: text }),
  obj({ target: oneOf("gcp"), keyFileRef: ref }),
  obj({ target: oneOf("gcp"), identityProvider: text, serviceAccount: text }),
  obj({
    target: oneOf("server"),
    host: str(255),
    port: int(1, 65535),
    user: str(64),
    auth: any(
      obj({ kind: oneOf("password"), password: secret }),
      obj({ kind: oneOf("keyFile"), keyFileRef: ref, passphrase: optional(secret) }),
    ),
    acceptedFingerprint: optional(str(200)),
  }),
);

const dnsProvider = oneOf(...DNS_PROVIDER_IDS);
const dnsCredentials: Check<DnsCredentials> = any(
  obj({ provider: oneOf("cloudflare", "godaddy", "digitalocean", "hetzner"), token: secret }),
  obj({ provider: oneOf("route53"), accessKeyId: text, secretAccessKey: secret }),
  obj({ provider: oneOf("porkbun"), apiKey: secret, secretKey: secret }),
);
const none: Check<null> = (v) => (v === null ? null : invalid());
/** A Deployer from before the setting existed hands over settings without it. */
const absent: Check<null> = (v) => (v === null || v === undefined ? null : invalid());
const dnsHost: Check<DnsHost | null> = any(none, obj({ provider: dnsProvider, zone: obj({ id: str(300), name: str(253) }), proxied: bool }));

const settings: Check<SettingsInput> = obj({
  domain: text,
  name: text,
  region: text,
  zone: text,
  size: text,
  diskGb: num,
  project: any(none, obj({ id: str(300), name: str(300) })),
  dnsZone: text,
  dnsHost,
  onlyCloudflare: bool,
  signIn: any(
    obj({ kind: oneOf("builtin") }),
    obj({ kind: oneOf("oidc"), issuer: text, clientId: text, name: text }),
    obj({
      kind: oneOf("workos"), clientId: text, organizationId: text, joinRole: oneOf("editor", "commenter"), authkitDomain: text, name: text,
    }),
  ),
  image: any(obj({ kind: oneOf("release") }), obj({ kind: oneOf("custom"), image: text })),
  allowedNetworks: list(50, str(100)),
  answers: record(20, question, text),
  email: any(
    none,
    obj({ kind: oneOf("ses"), region: text, username: text, from: text, endpoint: optional(text) }),
    obj({ kind: oneOf("smtp"), host: text, port: num, security: oneOf("starttls", "tls"), username: text, from: text }),
  ),
  database: any(
    absent,
    obj({ kind: oneOf("managed"), size: text }),
    obj({ kind: oneOf("dynamodb") }),
    obj({ kind: oneOf("machine"), engine: oneOf(...DATABASE_ENGINES), size: text, diskGb: num }),
    obj({ kind: oneOf("shared"), engine: oneOf(...DATABASE_ENGINES), from: text }),
    obj({ kind: oneOf("own"), engine: oneOf(...DATABASE_ENGINES), host: text, port: num, name: text, username: text, tls: bool }),
  ),
  storage: any(
    absent,
    obj({ kind: oneOf("managed") }),
    obj({ kind: oneOf("own"), endpoint: text, region: text, bucket: text, accessKeyId: text }),
  ),
  clientSecret: optional(secret),
  // More than a product may ask: the passwords for email, the database and the storage.
  secretAnswers: optional(record(23, question, text)),
});

/** Settings from another Deployer, checked like the ones from a form. Throws when they are not settings. */
export const parseSettings = (value: unknown): SettingsInput => settings(value);

const sourceInput = obj({ repository: text, branch: text, token: optional(secret) });

const usage: Check<Usage> = obj({
  people: oneOf(...USAGE.people), agents: oneOf(...USAGE.agents), loss: oneOf(...USAGE.loss), files: oneOf(...USAGE.files), has: oneOf(...USAGE.has),
});

const ARGUMENTS: { [K in CallName]: Check<unknown>[] } = {
  appInfo: [],
  list: [],
  products: [],
  listedProducts: [],
  addProduct: [sourceInput],
  removeProduct: [product],
  source: [optional(product)],
  saveSource: [sourceInput, optional(product)],
  checkSource: [optional(product)],
  documentation: [],
  draftmesh: [],
  connectDraftmesh: [text],
  draftmeshWorkspaces: [],
  saveToDraftmesh: [
    list(1000, obj({ name: str(200, /^[\w.-]+\.png$/), png: str(8_000_000, /^[A-Za-z0-9+/]+={0,2}$/) })),
    optional(any(obj({ create: str(200, /\S/) }), obj({ id: str(200, /\S/) }))),
  ],
  openDraftmesh: [],
  disconnectDraftmesh: [],
  create: [oneOf(...TARGET_IDS), optional(product), optional(oneOf(...ENVIRONMENTS)), optional(sourceInput), optional(usage), optional(id)],
  setEnvironment: [id, any(none, oneOf(...ENVIRONMENTS))],
  pickFile: [oneOf("gcp-key", "ssh-key")],
  awsProfiles: [],
  savedKeys: [id, optional(dnsProvider)],
  googleKey: [id],
  connect: [id, credentials, bool, optional(bool)],
  connectSaved: [id, id, optional(bool)],
  options: [id, optional(text)],
  saveSettings: [id, settings],
  detectDns: [text],
  connectDns: [id, dnsCredentials, bool, optional(bool)],
  connectDnsSaved: [id, dnsProvider, id, optional(bool)],
  dnsZones: [id, dnsProvider],
  plan: [id, optional(bool)],
  apply: [id],
  discardPlan: [id],
  resume: [id],
  updateDns: [id],
  openSite: [id],
  openSetupLink: [id],
  renewSetupLink: [id],
  setSsh: [id, bool],
  setWebLimit: [id, bool],
  upgrade: [id],
  promote: [id, id],
  switchSource: [id, any(oneOf("common"), sourceInput), optional(bool)],
  turnOff: [id],
  turnOn: [id],
  backUp: [id, optional(text)],
  backups: [],
  saveBackup: [id],
  addBackup: [],
  removeBackup: [id],
  destroy: [id, text],
  forget: [id, optional(bool)],
  moveTo: [id, text],
  checkMove: [id],
  takeBack: [id, optional(bool)],
  replaceKey: [id],
  copyText: [str(20_000)],
  openLink: [oneOf(...LINK_IDS)],
  revealFolder: [id],
};

/** The calls that answer with a Result rather than a bare value. */
const PLAIN: ReadonlySet<CallName> = new Set(["appInfo", "list", "products", "listedProducts", "source", "checkSource", "pickFile", "awsProfiles", "copyText", "openLink", "revealFolder", "detectDns", "savedKeys", "draftmesh", "backups"]);

export const CALL_NAMES = Object.keys(ARGUMENTS) as CallName[];

/** Throws unless `args` are exactly what `name` takes. */
export function parseArguments<K extends CallName>(name: K, args: unknown[]): Parameters<Calls[K]> {
  const checks = ARGUMENTS[name];
  if (args.length > checks.length) return invalid();
  return checks.map((check, i) => check(args[i])) as Parameters<Calls[K]>;
}

const takesNull = (check: Check<unknown>): boolean => {
  try {
    return check(null) === null;
  } catch {
    return false;
  }
};

/** JSON has no undefined: an argument that was left out arrives as null. It stays null where null is a value of its own. */
export const argumentsFromJson = (name: CallName, args: unknown[]): unknown[] =>
  args.map((arg, i) => (arg === null && !takesNull(ARGUMENTS[name][i] ?? invalid) ? undefined : arg));

/** Runs one call from the renderer. A value that does not fit is an error the wizard can show. */
export async function dispatch(calls: Calls, name: CallName, args: unknown[]): Promise<unknown> {
  let parsed: unknown[];
  try {
    parsed = parseArguments(name, args);
  } catch (error) {
    if (PLAIN.has(name)) throw error;
    const refused: Result<never> & { fields?: FieldErrors } = {
      ok: false,
      error: { title: "Something you entered cannot be used.", hint: "Check that nothing is far too long or left half-filled, then try again." },
    };
    return refused;
  }
  return (calls[name] as (...a: unknown[]) => Promise<unknown>)(...parsed);
}

/** Only our own page, in a window's main frame. */
export function isTrustedSender(event: { senderFrame: { readonly origin: string; readonly parent: unknown } | null }): boolean {
  const frame = event.senderFrame;
  return frame !== null && frame.parent === null && frame.origin === APP_ORIGIN;
}
