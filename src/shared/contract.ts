// The one contract between the window (renderer) and the app (main process), and between the pages of a
// Deployer server and the server. The renderer never sees a secret again after it has sent it, never
// names a file path, and never sends a command: it picks from the methods of DeployerApi, and main
// validates every argument.

export const TARGET_IDS = ["digitalocean", "aws", "azure", "gcp", "server"] as const;
export type TargetId = (typeof TARGET_IDS)[number];

/**
 * What a deployment runs: "draftmesh", "deployer" (this Deployer as a server that admins open in a
 * browser), or a product that was added from its own repository.
 */
export type ProductId = string;

/** Something a product asks during setup. A password is never shown again after it was sent. */
export interface Question {
  id: string;
  /** The setting on the server that gets the answer. */
  env: string;
  label: string;
  hint?: string;
  type: "text" | "email" | "password";
  minLength?: number;
  optional?: boolean;
}
/** Where FieldErrors has the error of an answer. */
export const ANSWER_FIELD = "answer.";
export const answerField = (id: string): string => `${ANSWER_FIELD}${id}`;

/** What the pages know about a product. */
export interface ProductInfo {
  id: ProductId;
  /** In the middle of a sentence. */
  name: string;
  summary: string;
  /** What a server holds, such as "Your documents". */
  data: string;
  exampleDomain: string;
  memoryGb: number;
  /** It prints a one-time link to create the owner account. */
  ownerLink: boolean;
  /** It can limit which networks its pages open from (DeploymentSettings.allowedNetworks). */
  networks: boolean;
  /** An image somebody else publishes can be installed instead. */
  customImage: boolean;
  /** `oidc`: the path of the redirect address, or null without single sign-on. `workosAi`: AI tools can sign in through WorkOS. */
  signIn: { builtin: boolean; oidc: string | null; workos: boolean; workosAi: boolean };
  questions: Question[];
  /** It can send email (DeploymentSettings.email); null when it can't. `required`: it does not work without. `purpose`: what it sends. */
  email: { required: boolean; purpose: string | null } | null;
  /** Its database can be somewhere else than on its server (DeploymentSettings.database); null when it can't. */
  database: { engines: DatabaseEngine[]; /** At AWS it can use DynamoDB. */ dynamodb: boolean; /** The app can copy the one on the server. */ own: boolean } | null;
  /**
   * So can its files (DeploymentSettings.storage). `purpose`: what they are. `moves`: once it runs, they can leave the server ("away"), or also come back
   * ("both"). `stay`: what is on the server then stays there, and only new ones go elsewhere.
   */
  storage: { purpose: string | null; moves: "both" | "away" | null; stay: boolean } | null;
  /** The folder on the server that holds everything worth a backup. */
  dataFolder: string;
}

/** The data of a deployment in one file, which the Deployer keeps. It outlives the deployment. */
export interface BackupView {
  id: string;
  product: ProductId;
  productName: string;
  /** The address the deployment had. */
  domain: string;
  target: TargetId;
  createdAt: string;
  bytes: number;
  /** Where the product came from, for a new deployment with this data. */
  repository: string;
  branch: string;
  /** What is not in it, because it is at a place of the user's own. */
  without: ("database" | "files")[];
  /** The deployment that waits for this data, by name. */
  neededBy: string | null;
}

/** A file the user picked in a dialog main opened. Main keeps the path; the renderer gets a handle. */
export interface PickedFile {
  ref: string;
  name: string;
}

/** What the "connect" step sends. Held by main, in memory unless `remember` was asked for. */
export type Credentials =
  | { target: "digitalocean"; token: string }
  | { target: "aws"; kind: "keys"; accessKeyId: string; secretAccessKey: string; sessionToken?: string }
  | { target: "aws"; kind: "profile"; profile: string }
  | { target: "azure"; tenantId: string; clientId: string; clientSecret: string; subscriptionId: string }
  | { target: "gcp"; keyFileRef: string }
  /** Without a key file. Needs googleKey() first. */
  | { target: "gcp"; identityProvider: string; serviceAccount: string }
  | {
      target: "server";
      host: string;
      port: number;
      user: string;
      /** Used once, to install the app's own SSH key; never stored. */
      auth: { kind: "password"; password: string } | { kind: "keyFile"; keyFileRef: string; passphrase?: string };
      /** The SHA256 host-key fingerprint the user confirmed; absent on the first try. */
      acceptedFingerprint?: string;
    };

/** What the user gives Google Cloud, so that the app can sign in without a key file. Nothing in it is secret. */
export interface GoogleKey {
  fileName: string;
  /** The public key, as the file that Google takes. */
  json: string;
}

/** The companies whose DNS the app can write to directly, wherever the server is. */
export const DNS_PROVIDER_IDS = ["cloudflare", "godaddy", "route53", "digitalocean", "hetzner", "porkbun"] as const;
export type DnsProviderId = (typeof DNS_PROVIDER_IDS)[number];
export const DNS_NAMES: Record<DnsProviderId, string> = {
  cloudflare: "Cloudflare", godaddy: "GoDaddy", route53: "Amazon Route 53", digitalocean: "DigitalOcean",
  hetzner: "Hetzner", porkbun: "Porkbun",
};

export type DnsCredentials =
  | { provider: "cloudflare" | "godaddy" | "digitalocean" | "hetzner"; token: string }
  | { provider: "route53"; accessKeyId: string; secretAccessKey: string }
  | { provider: "porkbun"; apiKey: string; secretKey: string };

/** Sign-in details the app holds for other deployments. Never the details themselves. */
export interface SavedKeys {
  /** The ones that also fit this deployment, each once. */
  offers: SavedKey[];
  /** The other deployments that use the very details this one uses now, by name. */
  sharedWith: string[];
}

export interface SavedKey {
  /** A deployment that uses them. */
  from: string;
  /** The account at a cloud. null for a DNS provider, which does not name one. */
  account: string | null;
  /** Every deployment that uses them, by name. */
  usedBy: string[];
}

/** A domain managed at a DNS provider. */
export interface DnsZone {
  /** What the provider's API calls it: an id, or the name again. */
  id: string;
  /** Such as "example.com". */
  name: string;
}

export interface DnsHost {
  provider: DnsProviderId;
  zone: DnsZone;
  /** Visitors go through Cloudflare's proxy. No other provider has one. */
  proxied: boolean;
}

export interface Choice {
  value: string;
  label: string;
  /** Short secondary text, such as "2 vCPU, 4 GB memory". */
  detail?: string;
  /** US dollars per month, only when the provider's API gave it. */
  monthlyUsd?: number;
  memoryMb?: number;
  vcpus?: number;
  /** A server whose processor is not shared, or not limited to bursts. */
  steady?: boolean;
}

/** The pick lists for the settings step. An empty list means the target has no such setting. */
export interface TargetOptions {
  regions: Choice[];
  /** Google Cloud only: the zones of the asked-for region. */
  zones: Choice[];
  sizes: Choice[];
  /** DNS zones this account hosts. The app can create the record itself in one of these. */
  dnsZones: Choice[];
  /** What to preselect. */
  defaults: { region: string; zone: string; size: string };
  /**
   * The projects in the account; for AWS, the values its Project tag has in the region. `usual`: the one new
   * things go to by themselves. `problem`: they could not be listed, so there is nothing to choose from. null: the
   * target has none.
   */
  projects: { choices: Choice[]; usual: Choice | null; problem?: UserError } | null;
  /** The sizes of a managed database in the region. Empty where the app can't make one. */
  databases: Choice[];
  /** Why `dnsZones` may be incomplete. It matters only to somebody whose domain is managed in this account. */
  dnsNotice: string | null;
  /** Other problems worth showing that do not stop the user. */
  notices: string[];
}

export type SignInSettings =
  | { kind: "builtin" }
  | { kind: "oidc"; issuer: string; clientId: string; name: string }
  | {
      kind: "workos";
      clientId: string;
      /** Its people join on their own and lose access with it. "" leaves joining to invites. */
      organizationId: string;
      /** The role they join with. */
      joinRole: "editor" | "commenter";
      /** Lets AI tools sign in through WorkOS too. "" leaves that off. */
      authkitDomain: string;
      name: string;
    };

/** The mail service the product sends through. The password travels as the secret answer EMAIL_PASSWORD. */
export type EmailSettings =
  /** Amazon SES. `endpoint`: the server of a Mail Manager user name (isMailManager), which has one of its own. Any other follows from the region. */
  | { kind: "ses"; region: string; username: string; from: string; endpoint?: string }
  /** `username`: "" when the service wants no sign-in. */
  | { kind: "smtp"; host: string; port: number; security: "starttls" | "tls"; username: string; from: string };
/** Among the secret answers. No product that can send email may have a question with this id. */
export const EMAIL_PASSWORD = "emailPassword";

export const DATABASE_ENGINES = ["postgres", "mysql", "mongodb"] as const;
export type DatabaseEngine = (typeof DATABASE_ENGINES)[number];
/** A database that is not on the product's server. The password travels as the secret answer DATABASE_PASSWORD. */
export type DatabaseSettings =
  /** A PostgreSQL that the app has the cloud make and run, in the account and region of the server. `size`: a TargetOptions.databases value. */
  | { kind: "managed"; size: string }
  /** Tables that the app makes in Amazon DynamoDB, in the account and region of the server. */
  | { kind: "dynamodb" }
  /** A second server that the app makes beside the product's, for its database alone. `size`: a TargetOptions.sizes value. */
  | { kind: "machine"; engine: DatabaseEngine; size: string; diskGb: number }
  /** On the data server ("machine") of another deployment, whose id is `from`: a database there that only this product can open. */
  | { kind: "shared"; engine: DatabaseEngine; from: string }
  | { kind: "own"; engine: DatabaseEngine; host: string; port: number; name: string; username: string; tls: boolean };
/** Object storage for files, with the S3 interface. The secret access key travels as the secret answer STORAGE_SECRET. */
export type StorageSettings =
  /** A bucket that the app makes in the account and region of the server. */
  | { kind: "managed" }
  /** `endpoint`: such as "https://s3.example.com". */
  | { kind: "own"; endpoint: string; region: string; bucket: string; accessKeyId: string };
/** Among the secret answers, as EMAIL_PASSWORD. */
export const DATABASE_PASSWORD = "databasePassword";
export const STORAGE_SECRET = "storageSecret";

/** Groups the resources in the account: a project at DigitalOcean, a Project tag at AWS. */
export interface ProjectSettings {
  /** A TargetOptions.projects value. "": the one with this name, which the app creates if there is none. */
  id: string;
  name: string;
}

export type ImageSettings =
  /** Built on the server from the source commit this deployment is pinned to. */
  | { kind: "release" }
  | { kind: "custom"; image: string };

export interface DeploymentSettings {
  domain: string;
  /** Names the cloud resources. Unused by `server`. */
  name: string;
  region: string;
  zone: string;
  size: string;
  diskGb: number;
  /** null leaves it to the provider: DigitalOcean's default project, or no tag. */
  project: ProjectSettings | null;
  /** A dnsZones value, or "" when the user creates the record. */
  dnsZone: string;
  /** Where the app itself writes the address record, when `dnsZone` is "". */
  dnsHost: DnsHost | null;
  /**
   * Once the site opens through Cloudflare's proxy, its firewall lets nobody else in. Counts only on a
   * cloud, and with `dnsHost.proxied`.
   */
  onlyCloudflare: boolean;
  signIn: SignInSettings;
  image: ImageSettings;
  /** A Deployer only: the address ranges its pages open from. Empty lets any address try to sign in. */
  allowedNetworks: string[];
  /** What the user answered to the product's questions, by their id. Never a password. */
  answers: Record<string, string>;
  /** null: the product sends no email. */
  email: EmailSettings | null;
  /** null: on the product's server. What is chosen here stays, because nothing moves the data. */
  database: DatabaseSettings | null;
  storage: StorageSettings | null;
}

/**
 * `clientSecret`: undefined keeps the stored one, "" clears it. For WorkOS it is the API key.
 * `secretAnswers`: the answers that are passwords; one that is left out stays as it is.
 */
export interface SettingsInput extends DeploymentSettings {
  clientSecret?: string;
  secretAnswers?: Record<string, string>;
}

/** Among the FieldErrors of switchSource(): the version may not read the data, so it needs a yes. */
export const OLDER_FIELD = "older";

/** Field name (a key of SettingsInput, answerField(), or "issuer" | "clientId" | "oidcName" | "organizationId" | "authkitDomain" | "image" | "emailRegion" | "emailEndpoint" | "emailHost" | "emailPort" | "emailUsername" | "emailFrom" | "databaseHost" | "databasePort" | "databaseName" | "databaseUsername" | "databaseSize" | "databaseDisk" | "storageEndpoint" | "storageRegion" | "storageBucket" | "storageAccessKeyId") to message. */
export type FieldErrors = Record<string, string>;

export interface UserError {
  /** One sentence: what went wrong. */
  title: string;
  /** What to do about it, in plain words. Never a command to run. */
  hint: string;
  /** Raw output for a "Show details" disclosure, already redacted. */
  detail?: string;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: UserError; fields?: FieldErrors };

export type ConnectOutcome =
  | { kind: "connected"; accountLabel: string }
  /** `server` only: ask the user to confirm the fingerprint, then connect again with it. */
  | {
      kind: "confirmHostKey";
      fingerprint: string;
      /** The fingerprint this address had before, when it is a different one: warn, don't greet. */
      previous?: string;
    };

export type Stage =
  /** Being configured; nothing exists yet. */
  | "draft"
  /** Terraform is working out the plan. */
  | "planning"
  /** `review` is set; waiting for the user's go-ahead. */
  | "review"
  | "applying"
  /** The machine exists; `finishing` is set (DNS, install, certificate). */
  | "finishing"
  | "ready"
  /** Turned off to save money: `off` is set. */
  | "off"
  /** `error` is set. `hasResources` says whether anything may exist (and cost money). */
  | "failed"
  | "removing"
  /** On its way to a Deployer server, or there already: `move` is set. Nothing changes it here any more. */
  | "moved";

export type StepState = "pending" | "active" | "done" | "failed";

/** One line of what a step did, already redacted. */
export interface LogLine {
  /** When the app read it, as an ISO date. Left out for what the server had printed before. */
  at?: string;
  text: string;
}

export interface ProgressStep {
  id: string;
  label: string;
  state: StepState;
  /** For example "12 s". */
  note?: string;
  /** What it has done so far, the newest lines only. Left out while there is nothing. */
  log?: LogLine[];
}

export interface PlanReview {
  create: { label: string; count: number }[];
  change: { label: string; count: number }[];
  remove: { label: string; count: number }[];
  /** The machine is replaced: a few minutes of downtime, documents kept. */
  replacesMachine: boolean;
  /** The product is changed on the server it has: visitors wait for some seconds. */
  inPlace: boolean;
  /** The server stays, but restarts with another size. The site is down meanwhile. */
  resizes: boolean;
  /** The server's price from the provider's API (the documents disk is extra); null when unknown. */
  monthlyUsd: number | null;
  /** Where to look up prices when monthlyUsd is null. */
  pricingUrl: string | null;
  /**
   * The address record the app will write at a DNS provider. `replaces`: where the name leads now, if
   * that is somewhere else. `proxyOnly`: the address is right, and only the proxy is turned on or off.
   */
  dns: { provider: DnsProviderId; domain: string; replaces: string | null; proxied: boolean; proxyOnly: boolean } | null;
  /** Addresses of the server that WorkOS does not have yet, or that the API key may not look up. Null when there is nothing to say. */
  workos: { add: WorkosAddress[]; byHand: WorkosAddress[] } | null;
  /** The project the app moves the server to. `create`: it makes the project first. Null when there is nothing to move. */
  project: { name: string; create: boolean } | null;
  /**
   * The code comes from another repository or branch than now. `older`: the new version lacks something that the server runs now, or
   * nobody could say, and the user went on all the same. Null when it stays.
   */
  source: { from: CodeVersion; to: CodeVersion; older: boolean } | null;
  /** What goes to another place (DeploymentView.dataMoves has the one it is at). Null when nothing does. */
  moves: { database: boolean; files: boolean } | null;
}
export interface CodeVersion {
  repository: string;
  branch: string;
  commit: string;
}

/** `ai`: where AI tools connect, which WorkOS calls a resource indicator. */
export interface WorkosAddress {
  kind: "redirect" | "signOut" | "ai";
  uri: string;
}

export interface Finishing {
  publicIp: string;
  dns: {
    /** True when the app sees to the record itself. */
    automatic: boolean;
    /** Where the app writes it, as deployed: the settings may hold a later choice. */
    host: DnsHost | null;
    /** Why the app could not. The user can add the record by hand, or updateDns() tries again. */
    problem: UserError | null;
    /** `proxied`: the name leads to Cloudflare's proxy, and the site has not answered through it yet. */
    state: "waiting" | "proxied" | "resolved" | "wrong";
    /** The addresses the name resolves to now, when `wrong`. */
    found: string[];
    log: LogLine[];
  };
  install: { state: StepState; lines: string[] };
  site: { state: StepState; log: LogLine[] };
  /** The data of a backup (DeploymentView.restoring) goes on the server once the site is up. "done": it is there. null: no backup. */
  restore: { state: StepState; log: LogLine[] } | null;
  /** A one-time setup link has been read. The link itself never reaches the renderer. */
  setupLinkReady: boolean;
}

/** How far the limit to Cloudflare's addresses is (DeploymentSettings.onlyCloudflare). */
export type WebLimitState =
  /** Everyone can connect, as the user wants. */
  | "off"
  /** The server's configuration is from before the limit existed: it needs an update first. */
  | "unavailable"
  /** Wanted. The app waits until it is sure that the site opens through Cloudflare. */
  | "waiting"
  /** Wanted, but the app needs the sign-in details of the cloud account again. */
  | "connect"
  /** The firewall is being changed right now. */
  | "changing"
  /** The last try failed, and everyone can connect; `problem` says why. */
  | "stuck"
  | "on"
  /** On, but the app has not seen the site open since. It may be closed to everyone. */
  | "unsure"
  /** On, and Cloudflare has added addresses since. */
  | "outdated"
  /** On, but the name does not lead to Cloudflare: the site is closed to everyone. */
  | "bypassed"
  /** Not wanted any more, but the firewall may still have it. */
  | "opening";

/** What a server is for. Only a label, except that a production server can be updated to what a staging server runs. */
export const ENVIRONMENTS = ["dev", "staging", "production"] as const;
export type Environment = (typeof ENVIRONMENTS)[number];
export const ENVIRONMENT_NAMES: Record<Environment, string> = { dev: "Dev", staging: "Staging", production: "Production" };

/** What somebody said about how they will use a product. It decides what the setup suggests (suggest.ts), and nothing else. */
export const USAGE = {
  /** 1, 2 to 10, 11 to 50, 51 to 200, 201 to 500, more. */
  people: ["one", "few", "team", "company", "midsize", "large"],
  /** AI agents and other programs. */
  agents: ["none", "some", "many"],
  /** How bad it is to lose a day of work. */
  loss: ["trial", "bearable", "critical"],
  files: ["few", "many"],
  has: ["none", "aws", "azure", "gcp", "server"],
} as const;
export type Usage = { -readonly [K in keyof typeof USAGE]: (typeof USAGE)[K][number] };

export interface DeploymentView {
  id: string;
  /** null: not said. */
  usage: Usage | null;
  /** null: not said. */
  environment: Environment | null;
  product: ProductId;
  /** The product, as the next deployment installs it. */
  about: ProductInfo;
  target: TargetId;
  stage: Stage;
  createdAt: string;
  settings: DeploymentSettings;
  hasClientSecret: boolean;
  /** The ids of the questions with a saved password. */
  answered: string[];
  /** "missing": the user must reconnect before a cloud action. */
  credentials: "missing" | "session" | "remembered";
  accountLabel: string | null;
  /** The DNS providers the app has sign-in details for. */
  dnsConnected: DnsProviderId[];
  /** The app made the live address record at a DNS provider, and deletes it with the deployment. */
  ownsDnsRecord: boolean;
  /**
   * Address records the app made and could not delete yet: of a deleted deployment (without
   * `hasResources`), or of names a running site had before. updateDns() tries again.
   */
  dnsLeft: { provider: DnsProviderId; domain: string }[];
  /** Something may exist in the cloud account or on the server. */
  hasResources: boolean;
  /**
   * stage "moved". "sending": the app does not know whether the server at `to` has it. "waiting": an owner there has to accept
   * it. "done": it is managed there now. `silent`: that server gave no answer last time, so takeBack(id, true) would be accepted.
   */
  move: { to: string; state: "sending" | "waiting" | "done"; silent: boolean } | null;
  /** stage "off". "partly": turning it off or on stopped half-way, and either can be tried again. */
  off: "off" | "partly" | null;
  /** stage "applying" (or "planning"), while it is being turned off or on, or backed up. */
  turning: "off" | "on" | "backup" | null;
  /** A new version or changed settings are on their way to a server that stays. The product runs as before until the swap. */
  updating: boolean;
  /** backUp() can be used for it once it is ready. */
  canBackUp: boolean;
  /** It gets the data of this backup, which is not there yet. */
  restoring: { domain: string; createdAt: string; /** It is this deployment's own, which goes to another place. */ moving: boolean } | null;
  /** turnOff() can be used for it, now or once it is at rest. */
  canTurnOff: boolean;
  /** It is off, and turning it on makes a new server. Until then its settings can still change. */
  rebuilds: boolean;
  /** It came from another Deployer, whose key still opens the server until replaceKey(). */
  keyDue: boolean;
  url: string;
  progress: ProgressStep[];
  review: PlanReview | null;
  finishing: Finishing | null;
  error: UserError | null;
  /** The last remote access, setup link or similar request failed; the deployment itself is as it was. */
  problem: UserError | null;
  /** stage "failed" because a delete stopped part-way: "try again" means destroy(), never plan(). */
  removalFailed: boolean;
  /**
   * forget(id, true) would be accepted: a delete of the user's own server failed, or the last delete
   * of a cloud deployment found nothing of it in the account. The stage can be any that is at rest.
   */
  canAbandon: boolean;
  /** discardPlan() would be accepted: it drops a plan, a failed plan, or edits not deployed yet. */
  canDiscard: boolean;
  /** The documents disk can no longer be changed. */
  diskFixed: boolean;
  /** Nor can the place of the database and the files, for now or for good: see dataMoves. */
  dataFixed: boolean;
  /** Something is deployed, and the app can move its data. Where that is now. */
  dataMoves: Pick<DeploymentSettings, "database" | "storage"> | null;
  /** Data servers of other deployments in the same account that this one's database could go to. In any region: only those in its own will do. */
  dataServers: { id: string; name: string; engine: DatabaseEngine; region: string }[];
  /** The deployment whose data server this one uses. Null when it uses none. */
  dataServer: string | null;
  /** The others with a database on this one's data server. `here`: in this list, so they have to be deleted first. */
  sharesData: { name: string; here: boolean }[];
  /** Clouds only: SSH is reachable from the user's address. */
  sshOpen: boolean;
  /** Null when the site does not go through Cloudflare's proxy, or its firewall is not the app's. */
  webLimit: WebLimitState | null;
  /** The next deployment can limit the site to Cloudflare. False until an update for a server from an older version of the app. */
  canLimitWeb: boolean;
  /** The next deployment can put the server in a project. False on AWS until an update for a server from an older version of the app. */
  canSetProject: boolean;
  /** The commit the server runs or will run, for `image.kind === "release"`. */
  releaseCommit: string;
  /** The repository that commit is from, such as "https://github.com/GordoLabs/draftmesh_oss". */
  repository: string;
  /** The branch it was the newest commit of. */
  branch: string;
  /** Where its updates come from, when that is its own choice. null: from the source of the product. */
  ownSource: SourceView | null;
  /** The source (SourceView) has another commit than the deployment runs. */
  upgradeAvailable: boolean;
}

/** Where new servers and updates get a product from: the newest commit of one branch. */
/** A product the Deployer knows about, whether or not it was added yet. */
export interface ListedProduct {
  id: ProductId;
  name: string;
  summary: string;
  repository: string;
  branch: string;
}

export interface SourceView {
  product: ProductId;
  /** Without ".git" at the end. */
  repository: string;
  branch: string;
  /** The public repository of DraftMesh or the Deployer, and its main branch. Always false for an added product. */
  isDefault: boolean;
  /** For a private repository. "missing": it was not kept, and has to be entered again. */
  token: "none" | "saved" | "missing";
  /** The newest commit seen on the branch; null when there is none yet. */
  commit: string | null;
  /** When the branch was last read. null: never, so `commit` is the one that came with the Deployer. */
  checkedAt: string | null;
  /** Why the last look failed. `commit` is then from an earlier one. */
  problem: UserError | null;
}

export interface SourceInput {
  /** "owner/name" on github.com, or the address of a repository on github.com or a GitHub Enterprise or Forgejo server. */
  repository: string;
  branch: string;
  /** undefined keeps the saved one while the repository stays the same, "" removes it. */
  token?: string;
}

export interface AppInfo {
  /** "server": the pages are open in a browser, and everything happens on the Deployer's server. */
  edition: "app" | "server";
  version: string;
  platform: "darwin" | "win32" | "linux";
  /** The OS can encrypt remembered credentials. When false, `remember` is refused. */
  canRemember: boolean;
}

/** A main page about all deployments, a page with the details of each one, and the pictures they show. Holds no secret. */
export interface Documentation {
  /** For the file that people save, without an ending. */
  name: string;
  /** Markdown files, the main one first. They lead to each other by these paths. */
  pages: { path: string; markdown: string }[];
  /** In the folder images beside the main page. The pages turn each SVG into the PNG that the name promises. */
  pictures: { name: string; svg: string; width: number; height: number }[];
}

/** The DraftMesh that the documentation is kept in. */
export interface DraftmeshView {
  /** null: none yet. */
  address: string | null;
  /** The name of the workspace. null: the next save needs a place. */
  workspace: string | null;
  savedAt: string | null;
  /** The name of the account there. null: whoever asks has to sign in first. */
  signedInAs: string | null;
  /** A sign-in is open in the browser. */
  waiting: boolean;
  /** Why the last sign-in did not work. */
  problem: UserError | null;
}
export interface DraftmeshWorkspaces {
  /** An older DraftMesh does not let apps create workspaces, and some people may not. */
  canCreate: boolean;
  workspaces: { id: string; name: string }[];
}
/** A new workspace with this name, or one that is there. */
export type DraftmeshPlace = { create: string } | { id: string };
/** One of the pictures of Documentation, drawn: a PNG as base64. */
export interface DraftmeshPicture { name: string; png: string }
export interface DraftmeshSaved {
  workspace: string;
  /** In how many places a change that people made there gave way to how things are now. */
  replaced: number;
  /** Pages about deployments that are gone. They stay, because people wrote in them. */
  kept: string[];
}

/** The links the renderer may ask main to open. Main owns the URLs. */
export const LINK_IDS = [
  "do-signup", "do-token", "aws-signup", "aws-keys", "aws-pricing", "gcp-signup", "gcp-new-project", "gcp-service-accounts",
  "gcp-compute-api", "gcp-pricing", "gcp-sign-in-apis", "gcp-identity-pools", "gcp-database-apis", "gcp-database-pricing", "gcp-storage-apis", "azure-signup", "azure-apps", "azure-subscriptions", "azure-pricing", "azure-database-pricing", "deployment-guide", "deployer-security", "ci-updates",
  "workos-keys", "workos-organizations", "workos-guide", "entra-apps", "google-clients", "cloudflare-tokens", "godaddy-tokens", "hetzner-console", "porkbun-keys",
  "ses-guide", "ses-identities", "ses-smtp", "ses-account", "do-database-pricing", "aws-database-pricing", "aws-dynamodb-pricing",
] as const;
export type LinkId = (typeof LINK_IDS)[number];

export interface DeployerApi {
  appInfo(): Promise<AppInfo>;
  list(): Promise<DeploymentView[]>;
  /** Called with the full view after every change. Returns the unsubscribe function. */
  onChange(listener: (view: DeploymentView) => void): () => void;
  /** Called with the id after a deployment is removed from the list. */
  onRemoved(listener: (id: string) => void): () => void;

  /** What can be deployed: DraftMesh, the Deployer as a server, then the added products. */
  products(): Promise<ProductInfo[]>;
  /** The products this Deployer comes with a list of. One is added, like any other, before its first deployment. */
  listedProducts(): Promise<ListedProduct[]>;
  /** Reads deployer.json at the newest commit of a repository, and adds the product it describes. */
  addProduct(input: SourceInput): Promise<Result<ProductInfo>>;
  /** Refused while a deployment runs it. */
  removeProduct(product: ProductId): Promise<Result<null>>;

  /** Where new servers and updates come from. One setting for all deployments of a product; DraftMesh when left out. */
  source(product?: ProductId): Promise<SourceView>;
  /** Changes it, once the branch could be read there. Running servers follow with their next update. */
  saveSource(input: SourceInput, product?: ProductId): Promise<Result<SourceView>>;
  /** Looks for a newer commit now, also for the deployments of this product that have a source of their own. */
  checkSource(product?: ProductId): Promise<SourceView>;

  /** Written afresh from the records. Refused while there is nothing to describe. */
  documentation(): Promise<Result<Documentation>>;
  /** Where the documentation is kept in DraftMesh, for whoever asks. */
  draftmesh(): Promise<DraftmeshView>;
  /** Opens the sign-in of the DraftMesh at this address in the browser; follow draftmesh(). */
  connectDraftmesh(address: string): Promise<Result<null>>;
  draftmeshWorkspaces(): Promise<Result<DraftmeshWorkspaces>>;
  /** Writes the documentation afresh, and saves it there with these pictures of it. `place` is needed the first time only. */
  saveToDraftmesh(pictures: DraftmeshPicture[], place?: DraftmeshPlace): Promise<Result<DraftmeshSaved>>;
  openDraftmesh(): Promise<Result<null>>;
  /** Forgets that DraftMesh and the sign-ins to it. What was saved there stays. */
  disconnectDraftmesh(): Promise<Result<null>>;

  /**
   * `source`: a repository or branch for this deployment alone. `usage`: the settings start with what suits it. `backup`: they start with
   * the ones in this backup, and its data goes on the server once that runs.
   */
  create(target: TargetId, product?: ProductId, environment?: Environment, source?: SourceInput, usage?: Usage, backup?: string): Promise<Result<DeploymentView>>;
  /** Changes the label at once. Nothing on the server changes. */
  setEnvironment(id: string, environment: Environment | null): Promise<Result<null>>;
  pickFile(purpose: "gcp-key" | "ssh-key"): Promise<PickedFile | null>;
  awsProfiles(): Promise<string[]>;
  /** What the user can pick instead of entering it again: for the cloud account, or for a DNS provider. */
  savedKeys(id: string, provider?: DnsProviderId): Promise<SavedKeys>;
  /** The public half of the key that this deployment signs in to Google Cloud with. Makes one when there is none. */
  googleKey(id: string): Promise<Result<GoogleKey>>;
  /** `everywhere`: also for the deployments in `sharedWith`, as far as the new details reach what they have. */
  connect(id: string, credentials: Credentials, remember: boolean, everywhere?: boolean): Promise<Result<ConnectOutcome>>;
  /** Connects with the details of the deployment `from`, checked again first. */
  connectSaved(id: string, from: string, everywhere?: boolean): Promise<Result<ConnectOutcome>>;
  options(id: string, region?: string): Promise<Result<TargetOptions>>;
  saveSettings(id: string, input: SettingsInput): Promise<Result<DeploymentView>>;

  /** Who runs the name servers of a domain: a provider the app knows, "other", or null when unknown. */
  detectDns(domain: string): Promise<DnsProviderId | "other" | null>;
  /** Checks and keeps the sign-in details for a DNS provider, and lists its domains. */
  connectDns(id: string, credentials: DnsCredentials, remember: boolean, everywhere?: boolean): Promise<Result<DnsZone[]>>;
  connectDnsSaved(id: string, provider: DnsProviderId, from: string, everywhere?: boolean): Promise<Result<DnsZone[]>>;
  /** The domains at a provider in `dnsConnected`. */
  dnsZones(id: string, provider: DnsProviderId): Promise<Result<DnsZone[]>>;

  /** Starts planning; follow the view. Also how a failed or ready deployment is changed. `anew`: with a new server in the place of the old one. */
  plan(id: string, anew?: boolean): Promise<Result<null>>;
  /** Carries out the reviewed plan. Refused unless the stage is "review". */
  apply(id: string): Promise<Result<null>>;
  /** Leaves "review" (or a failed plan) without applying, and drops edits that were not deployed. */
  discardPlan(id: string): Promise<Result<null>>;
  /** Runs the finishing checks again (after a failure there, or an app restart). */
  resume(id: string): Promise<Result<null>>;
  /** Tries again to write the address record while finishing, or to delete the ones in `dnsLeft`. */
  updateDns(id: string): Promise<Result<null>>;

  openSite(id: string): Promise<Result<null>>;
  /** Opens the one-time setup link in the browser. */
  openSetupLink(id: string): Promise<Result<null>>;
  /** Restarts the product on the server so that it prints a new link, and reads it. */
  renewSetupLink(id: string): Promise<Result<null>>;
  /** Clouds only: opens SSH to this computer's current address, or closes it. */
  setSsh(id: string, open: boolean): Promise<Result<null>>;
  /**
   * Clouds only. On: lets only Cloudflare connect to the site, once it opens that way; again, it brings
   * the list of addresses up to date. Off: lets everyone connect.
   */
  setWebLimit(id: string, on: boolean): Promise<Result<null>>;
  /** Pins the deployment to the newest commit of the source, then plans. */
  upgrade(id: string): Promise<Result<null>>;
  /** As upgrade(), to the version the staging server `from` runs. For a production server of the same product. */
  promote(id: string, from: string): Promise<Result<null>>;
  /**
   * As upgrade(), to the newest commit of another repository or branch, where its updates come from once that is deployed. "common":
   * back to the source of the product. A commit without everything the server runs now is refused with the field OLDER_FIELD, unless `older`.
   * For a deployment that does not exist yet, it only saves the choice.
   */
  switchSource(id: string, input: SourceInput | "common", older?: boolean): Promise<Result<null>>;
  /**
   * Clouds only. Stops the site to save money, and keeps the data, the address and the settings. What the cloud charges for even when it
   * is stopped is deleted, as far as it can be made again without a loss.
   */
  turnOff(id: string): Promise<Result<null>>;
  /**
   * Brings it back as it was; follow the view, as after a deployment. Ends in "review" when there is something the user has not agreed to
   * yet, such as settings that changed meanwhile.
   */
  turnOn(id: string): Promise<Result<null>>;
  /**
   * Stops the product, copies its data here, checks the copy and starts the product again; follow the view. With `deleteDomain`, which must equal
   * the domain, the product stays stopped and the deployment is deleted, but only once the backup has been checked.
   */
  backUp(id: string, deleteDomain?: string): Promise<Result<null>>;
  /** The newest first. */
  backups(): Promise<BackupView[]>;
  /** Saves a copy where the user wants it. Nothing happens when they choose no place. */
  saveBackup(backup: string): Promise<Result<null>>;
  /** Takes in a file that saveBackup() made, here or elsewhere. null: no file was chosen. */
  addBackup(): Promise<Result<BackupView | null>>;
  /** Deletes it for good. Refused while a deployment waits for it. */
  removeBackup(backup: string): Promise<Result<null>>;
  /** Deletes everything, documents included. `confirmDomain` must equal the domain. */
  destroy(id: string, confirmDomain: string): Promise<Result<null>>;
  /**
   * Removes a deployment from the list. One with resources is refused, except with `abandon` while the
   * view says canAbandon: the machine is gone or unreachable, and nothing of it is touched.
   */
  forget(id: string, abandon?: boolean): Promise<Result<null>>;

  /**
   * The app only: hands a running deployment to the Deployer server that made this code. From then on nothing changes it here.
   * An owner accepts it there; the app then deletes its keys and records of it.
   */
  moveTo(id: string, code: string): Promise<Result<null>>;
  /** Asks that server how far it is. */
  checkMove(id: string): Promise<Result<null>>;
  /**
   * Calls a move off, as long as nobody has accepted it. `anyway`: also without an answer from the server, which is right only when that
   * server is gone for good.
   */
  takeBack(id: string, anyway?: boolean): Promise<Result<null>>;
  /** Gives the server of a deployment that came from another Deployer a new SSH key, takes the old one off, and turns remote access off. */
  replaceKey(id: string): Promise<Result<null>>;

  copyText(text: string): Promise<void>;
  openLink(link: LinkId): Promise<void>;
  /** Shows the deployment's folder (Terraform state, settings) in the file manager. */
  revealFolder(id: string): Promise<void>;
}
