// The seams between the main-process modules, so each can be built and tested against fakes.
import type { Readable, Writable } from "node:stream";
import type {
  DatabaseEngine, Environment,  Choice, ConnectOutcome, Credentials, DeploymentSettings, DnsCredentials, DnsProviderId, DnsZone, FieldErrors, PlanReview, ProductId, ProjectSettings, SettingsInput, SourceInput, SourceView, TargetId, TargetOptions, Usage, UserError, WorkosAddress,
} from "./contract";

import type { Product } from "../products";
import type { Moving, Places } from "./moves";

/** Thrown by any module for a failure the user can act on; the manager turns it into a UserError. */
export class DeployError extends Error {
  readonly user: UserError;
  constructor(user: UserError, options?: { cause?: unknown }) {
    super(user.title, options);
    this.name = "DeployError";
    this.user = user;
  }
}

/** A delete found nothing of the deployment in the account it was made in, although the state names resources. */
export class NothingFoundError extends DeployError {
  constructor(user: UserError) {
    super(user);
    this.name = "NothingFoundError";
  }
}

// --- DNS providers ---------------------------------------------------------

/** One value of an address record. */
export interface AddressRecord {
  /** What the provider's API calls it. */
  id: string;
  type: "A" | "AAAA" | "CNAME";
  value: string;
  /** Visitors get Cloudflare's addresses instead of `value`. */
  proxied?: true;
  /** It answers by rules the app cannot keep. */
  routed?: true;
}

export interface DnsCall {
  credentials: DnsCredentials;
  signal?: AbortSignal;
}

/** The app only ever touches single A records at one name. Every method throws DeployError. */
export interface DnsProvider {
  /** The domains these details can change. Also how new details are checked. */
  zones(call: DnsCall): Promise<DnsZone[]>;
  /** The A, AAAA and CNAME records at exactly `domain`. */
  find(call: DnsCall, zone: DnsZone, domain: string): Promise<AddressRecord[]>;
  /** Adds an A record where find() returned none. `proxied` matters at Cloudflare only. */
  create(call: DnsCall, zone: DnsZone, domain: string, ip: string, proxied: boolean): Promise<void>;
  /** Points the only A record at `ip`. */
  update(call: DnsCall, zone: DnsZone, domain: string, record: AddressRecord, ip: string, proxied: boolean): Promise<void>;
  /** Deletes the only A record. */
  remove(call: DnsCall, zone: DnsZone, domain: string, record: AddressRecord): Promise<void>;
}

/** An A record the app made. Kept from just before it is written until it is known to be gone. */
export interface ManagedDns {
  provider: DnsProviderId;
  zone: DnsZone;
  domain: string;
  ip: string;
  proxied: boolean;
  /** The provider confirmed it. Without that, a record at the address may also be one the user added. */
  written: boolean;
}

// --- WorkOS ----------------------------------------------------------------

/** Adds to the user's WorkOS environment what a server needs there. Every method throws DeployError. */
export interface WorkosSetup {
  /** Changes nothing. `add`: not there yet. `byHand`: the key may not look, so the user has to. */
  check(apiKey: string, addresses: WorkosAddress[]): Promise<{ add: WorkosAddress[]; byHand: WorkosAddress[] }>;
  /** Safe to repeat. */
  add(apiKey: string, addresses: WorkosAddress[]): Promise<void>;
}

// --- What is on disk -------------------------------------------------------

/** Where a data server is and how another deployment gets in: the output `shared_data` in terraform/. */
interface DataServerAddress {
  host: string;
  port: number;
  /** What the cloud needs to know to let a server in: see the variable `shared_data`. */
  network: Record<string, string>;
}
export interface DataShare extends DataServerAddress {
  /** Who has which of the databases, by number from 1. `gone`: deleted since. The data is still there, so nobody else gets the number. */
  used: { slot: number; id: string; name: string; gone: boolean }[];
}
export interface SharedData extends DataServerAddress {
  /** The deployment with the data server, and what it was called. */
  from: string;
  name: string;
  slot: number;
}

/** One deployment, as persisted (no secrets). */
export interface DeploymentRecord {
  version: 1;
  id: string;
  product: ProductId;
  /** What its settings file said at `releaseCommit`; null for DraftMesh and the Deployer, which this app knows. Read it with productOf(). */
  definition: Product | null;
  target: TargetId;
  environment: Environment | null;
  usage: Usage | null;
  createdAt: string;
  settings: DeploymentSettings;
  accountLabel: string | null;
  /** The provider's stable id for the account (TargetAdapter.verify). The one thing accounts are compared by. */
  accountId: string | null;
  /** 40 hex characters: what `image.kind === "release"` builds. Changes only on upgrade. */
  releaseCommit: string;
  /** Where that commit is, without ".git". Changes with it. */
  repository: string;
  /** The branch it was the newest commit of. */
  branch: string;
  /** Its updates come from that repository and branch, whatever the source of the product is. */
  ownSource: boolean;
  /** The server needs an access token (DeploymentSecrets.gitToken) to read the repository. */
  privateRepository: boolean;
  /** Written before the first apply starts; cleared only after a destroy that succeeded. */
  hasResources: boolean;
  /** The last apply finished. */
  applied: boolean;
  /** Some apply finished since the resources were created: the data disk exists, so its size is fixed. */
  everApplied: boolean;
  /** The address and zone of the last apply that finished; null before the first. */
  deployedDns: { domain: string; dnsZone: string } | null;
  /** The addresses and zones of applies since then that did not finish: a DNS record found there may be their own. */
  attemptedDns: { domain: string; dnsZone: string }[] | null;
  /** Address records at DNS providers (settings.dnsHost) that are this deployment's own. */
  dnsRecords: ManagedDns[];
  /** Where the name leads now, when the user has agreed that the app points it here instead. */
  dnsReplaces: string | null;
  /** The user has agreed that the app turns Cloudflare's proxy on or off for a record that is right otherwise. */
  dnsProxyAgreed: boolean;
  /** A delete started and has not finished: only another delete (or forget) may follow. */
  removing: boolean;
  /**
   * Turned off to save money: the disks and the address are kept, and nothing answers. "partly" from before anything is stopped until all of
   * it is, and the same way back. `applied` stays true.
   */
  off: "off" | "partly" | null;
  /** The backup whose data goes on the server once that runs. `begun`: part of it may be there, so the product may not start before all of it is. null: none, or it is there. */
  restore: { backup: string; begun: boolean; /** It is this deployment's own data, on the way to the places in the settings. */ moving?: Moving } | null;
  /** The first-boot install failed, so the next follow() has to run it again. */
  installFailed: boolean;
  /**
   * A server that stays has to run a new script (the output `install_script`): the next follow() brings it there. Saved before the apply, and
   * kept until the site runs with it. `closes`: remote access was off before, and goes off again after it.
   */
  installDue: { closes: boolean } | null;
  /** The site answered and the finishing steps completed. */
  ready: boolean;
  /** The user's address SSH is open to ("203.0.113.7/32"), or "" when closed. */
  sshCidr: string;
  /** The Cloudflare ranges the site is limited to, sorted; empty while everyone may connect. */
  webLimit: string[];
  /** The user's address the limit lets in as well while a deployment is checked and SSH is closed, or "". */
  webSelf: string;
  /** The firewall may be limited, and the app has not seen the site open through Cloudflare since. Saved before the change. */
  webCheck: boolean;
  /** `server`: how to reach it. */
  server: { host: string; port: number; user: string } | null;
  /** Pinned SSH host key fingerprint ("SHA256:..."); null means trust the next one and pin it. */
  hostKey: string | null;
  /** Its data server, for the other deployments that use it too. Null without one, and for one that was made before they could. */
  share: DataShare | null;
  /** The place on the data server of another deployment (settings.database "shared"). Its password is the secret answer DATABASE_PASSWORD. */
  sharedData: SharedData | null;
  /** Outputs of the last apply. */
  outputs: { publicIp: string; url: string } | null;
  /**
   * On its way to a Deployer server, or there already ("done"). Saved before anything is sent, and nothing may change the deployment
   * here from then on. `talk` lets the app ask the server about this one move, and opens nothing.
   */
  move: { state: "sending" | "waiting" | "done"; to: string; id: string; talk: string } | null;
  /** It came from another Deployer, by the move with this id. */
  takeover: {
    id: string;
    /** That Deployer had the SSH key, so the server gets a new one. */
    keyDue: boolean;
    /** The public half of the key that is being replaced, from just before the new one is used until the old one is off the server. */
    retiring: string | null;
  } | null;
  /**
   * The public key the machine was created with, when the app uses another one since. The provider makes a new machine when this
   * changes, so the configuration keeps it until there is a new machine anyway.
   */
  bootKey: string | null;
}

export interface DeploymentSecrets {
  credentials?: StoredCredentials;
  oidcClientSecret?: string;
  /** The passwords among the answers to the product's questions, by the question's id. */
  answers?: Record<string, string>;
  /** The one the server was set up with. Another one would change its configuration. */
  gitToken?: string;
  /** The private half of the key whose public half the user is giving to Google, until it is among the credentials. */
  googleKey?: string;
  /** Kept for each provider, so that a record can still be deleted after the domain has moved to another. */
  dns?: Partial<Record<DnsProviderId, DnsCredentials>>;
}

/** Credentials once accepted. A file's contents are read when the user connects. */
export type StoredCredentials =
  | { target: "digitalocean"; token: string }
  | { target: "aws"; kind: "keys"; accessKeyId: string; secretAccessKey: string; sessionToken?: string }
  | { target: "aws"; kind: "profile"; profile: string }
  | { target: "azure"; tenantId: string; clientId: string; clientSecret: string; subscriptionId: string }
  | { target: "gcp"; serviceAccountJson: string }
  /** Without a key file: Google knows the public half of a key that the app made. */
  | { target: "gcp"; identityProvider: string; serviceAccount: string; privateKey: string }
  | { target: "server" };

export interface KeyPair {
  /** OpenSSH format, unencrypted. */
  privateKey: string;
  /** One `ssh-ed25519 AAAA... draftmesh-deployer` line. */
  publicKey: string;
  /** Path of the private key file (mode 0600). */
  privateKeyPath: string;
}

export interface DeploymentStore {
  list(): Promise<DeploymentRecord[]>;
  get(id: string): Promise<DeploymentRecord | null>;
  /** Atomic replace. Creates the folder (mode 0700) with its frozen template copy on first save. */
  save(record: DeploymentRecord): Promise<void>;
  /** Deletes the folder. The caller has checked hasResources. */
  remove(id: string): Promise<void>;
  /** Replaces the frozen template copy with this app's (on upgrade). Never touches state. */
  refreshTemplates(id: string): Promise<void>;
  /**
   * Makes the copy fit the record: the one from before a refresh comes back, unless the record has moved
   * to another release since. A copy the server does not run would make every change of the firewall more than that.
   */
  settleTemplates(id: string): Promise<void>;
  folder(id: string): string;
  /** The frozen template copy can limit who reaches the site. Terraform only warns about a variable it does not know. */
  canLimitWeb(id: string): Promise<boolean>;
  /** The frozen configuration has a `project` variable. */
  canTagProject(id: string): Promise<boolean>;
  /** Session secrets win over remembered ones. */
  secrets(id: string): Promise<DeploymentSecrets>;
  secretsKind(id: string): Promise<"missing" | "session" | "remembered">;
  setCredentials(id: string, credentials: StoredCredentials, remember: boolean): Promise<void>;
  setClientSecret(id: string, secret: string): Promise<void>;
  /** Adds to the saved ones. "" clears one. */
  setAnswers(id: string, answers: Record<string, string>): Promise<void>;
  /** "" clears it. */
  setGitToken(id: string, token: string): Promise<void>;
  /** "" clears it. */
  setGoogleKey(id: string, privateKey: string): Promise<void>;
  setDnsCredentials(id: string, credentials: DnsCredentials, remember: boolean): Promise<void>;
  /** The details secrets() has for this provider are remembered ones. */
  remembersDns(id: string, provider: DnsProviderId): Promise<boolean>;
  /** Created on first use. */
  keyPair(id: string): Promise<KeyPair>;
  /** The key that is to replace keyPair(). The same one until useNextKey(). */
  nextKey(id: string): Promise<KeyPair>;
  /** Makes nextKey() the deployment's key. The old one is gone from here. */
  useNextKey(id: string): Promise<void>;
  /** What another Deployer needs to take the deployment over. */
  pack(id: string): Promise<DeploymentFiles>;
  /** Creates the folder of a deployment that comes from elsewhere: all of it or nothing. */
  unpack(record: DeploymentRecord, files: DeploymentFiles): Promise<void>;
  /** Deletes everything but the record: another Deployer has the rest. */
  strip(id: string): Promise<void>;
}

export interface DeploymentFiles {
  /** The frozen template copy, by its path in there. */
  templates: Record<string, string>;
  /** The Terraform state. */
  state: string;
  /** The SSH key, as KeyPair.privateKey. */
  privateKey: string;
}

/** Electron's safeStorage, or a fake. */
export interface SecretBox {
  available(): boolean;
  encrypt(plain: string): Buffer;
  decrypt(sealed: Buffer): string;
}

// --- Where products come from ------------------------------------------------

/** What a server builds: one commit of one repository. */
export interface Release {
  repository: string;
  branch: string;
  commit: string;
  /** For a private repository. */
  token?: string;
  /** For an added product: its settings file at this commit. */
  definition?: Product;
}

export interface Source {
  view(): Omit<SourceView, "product">;
  /** The newest known commit, without asking anyone. */
  latest(): { repository: string; branch: string; commit: string | null; definition?: Product };
  /** The same, ready to install. Throws DeployError when there is no commit, or its token has to be entered again. */
  release(): Release;
  /** Throws DeployError, and changes nothing, when the branch can't be read. */
  save(input: SourceInput): Promise<void>;
  /** A failure is kept for view(). Never rejects. */
  check(): Promise<void>;
  /** The Deployer can be installed from this commit. null when that could not be found out. */
  hasDeployer(release: Release): Promise<boolean | null>;
  /** The release has everything `commit` has, and more. null when that could not be found out. */
  isAhead(release: Release, commit: string): Promise<boolean | null>;
  /** What the code host says about the checks of this commit. Never rejects. */
  checks(release: Release): Promise<Checks>;
}

/** "passed": at least one did, and no other failed or still runs. "none": nobody has reported one. "unreadable": the host did not say, or not all of it. */
export type Checks = "passed" | "running" | "failed" | "none" | "unreadable";

/** Where the source of one deployment begins. */
export interface SourceStart extends Release {
  /** The repository is private, whether or not the token is at hand. */
  needsToken: boolean;
  /** What messages call the product. */
  name: string;
}

/** The products that were added, each with a source of its own. */
export interface Shelf {
  /** By name. */
  products(): Product[];
  source(product: ProductId): Source | null;
  /** Throws DeployError when the repository has no usable settings file, or its product is there already. */
  add(input: SourceInput): Promise<Product>;
  remove(product: ProductId): void;
}

// --- Terraform -------------------------------------------------------------

export interface TerraformRun {
  /** The configuration folder's name under terraform. */
  root: TargetId;
  /** The deployment folder (DeploymentStore.folder). */
  folder: string;
  /** Written to a .tfvars.json file; never a secret. */
  vars: Record<string, unknown>;
  /** Provider credentials and TF_VAR_* secrets, for the child process only. */
  env: Record<string, string>;
  /** Strings to redact from anything reported. */
  redact: string[];
  /** A deployment has finished before, so its database and its bucket hold something: a plan that deletes one is refused. */
  inUse?: boolean;
  /** Except one that these go away from: the app has a copy, or makes one before it applies the plan. */
  leaves?: Moving;
  /** The address of a resource to make anew, also when nothing else asks for it. */
  replace?: string;
  signal?: AbortSignal;
}

export interface PlannedChange {
  /** Such as "aws_instance.this". */
  address: string;
  type: string;
  action: "create" | "update" | "delete" | "replace";
}

export interface TerraformEvent {
  kind: "init" | "start" | "progress" | "done" | "error";
  address?: string;
  action?: "create" | "update" | "delete" | "read";
  elapsedSeconds?: number;
  message: string;
}

export interface SavedResource {
  id: string;
  /** What the provider calls it, when that is not the id. */
  name: string;
}

export interface Terraform {
  /** Downloads and verifies the pinned Terraform when it is not there yet. */
  ensure(onProgress: (fraction: number) => void): Promise<void>;
  /** init and plan; the plan file stays in the folder for apply. Refuses to delete the data disk. */
  plan(run: TerraformRun, onEvent: (e: TerraformEvent) => void): Promise<PlannedChange[]>;
  /** Applies the plan file from the last plan(), then deletes it. */
  apply(run: TerraformRun, onEvent: (e: TerraformEvent) => void): Promise<void>;
  /** Drops the plan file. */
  discard(folder: string): Promise<void>;
  /**
   * Plans the delete, then awaits `beforeChange`, then deletes. A failure before that call changed
   * nothing. Throws NothingFoundError, before it, when the account holds none of the resources.
   */
  destroy(run: TerraformRun, onEvent: (e: TerraformEvent) => void, beforeChange: () => Promise<void>): Promise<void>;
  /** Deletes only these addresses and what hangs on them. Does nothing when they are gone. Refuses to delete a disk or a database. */
  destroyOnly(run: TerraformRun, addresses: string[], onEvent: (e: TerraformEvent) => void): Promise<void>;
  /** What the saved state holds, by address, without asking the provider. Resources inside modules are left out. */
  resources(folder: string): Promise<Record<string, SavedResource>>;
  outputs(run: TerraformRun): Promise<Record<string, string>>;
}

// --- Targets ---------------------------------------------------------------

export interface TargetContext {
  credentials: StoredCredentials;
  record: DeploymentRecord;
  keyPair: KeyPair;
}

export interface PowerContext extends TargetContext {
  /** What is there, from the Terraform state: names alone can be somebody else's. */
  resources: Record<string, SavedResource>;
  /** Rejects when the app closes. */
  wait(ms: number): Promise<void>;
  /** For the log of the step. */
  note(text: string): void;
}

/** How a deployment is turned off and on without losing its disks and its address. Every method is safe to repeat. */
export interface Power {
  /** Stops the machines, and the managed database where the provider can. Resolves when the machines have stopped. */
  off(ctx: PowerContext): Promise<void>;
  /** The provider charges for a stopped machine as well, so these are deleted then, and an apply makes them again. */
  deletes: string[];
  /** Starts what off() stopped. Not used where `deletes` names something. */
  on(ctx: PowerContext): Promise<void>;
  /** For a provider that starts a stopped database again by itself: stops it once more. */
  keepOff?(ctx: PowerContext): Promise<void>;
  /** Wakes what has to run for the provider to delete it with a last snapshot. */
  beforeDelete?(ctx: PowerContext): Promise<void>;
}

export interface TargetAdapter {
  id: TargetId;
  /** null: the machine is not the app's to turn off. */
  power: Power | null;
  /**
   * For a provider where Terraform takes the data disk away from a machine that still runs: shuts down the ones at these addresses, which the
   * next apply replaces. One that is gone already needs nothing.
   */
  stopToReplace?(ctx: PowerContext, addresses: string[]): Promise<void>;
  /** Checks the credentials against the provider and names the account. Throws DeployError. */
  verify(credentials: StoredCredentials): Promise<{ accountId: string; accountLabel: string }>;
  options(credentials: StoredCredentials, region: string | undefined): Promise<TargetOptions>;
  /** Target-specific settings checks, on top of the shared ones. */
  validate(settings: SettingsInput): FieldErrors;
  /**
   * Last checks and preparation before the plan: enabled APIs, name collisions, registering the SSH
   * key (DigitalOcean). Must be safe to repeat. Returns variables the preparation produced.
   */
  prepare(ctx: TargetContext): Promise<Record<string, unknown>>;
  /** Terraform variables, except extra_env, which the manager passes in the environment. */
  vars(ctx: TargetContext, prepared: Record<string, unknown>): Record<string, unknown>;
  /**
   * For a provider whose projects are moved into through its API, and not by Terraform (DigitalOcean): what
   * placeInProject() would do. Changes nothing. Throws DeployError when the chosen project is gone.
   */
  planProject?(ctx: TargetContext): Promise<PlanReview["project"]>;
  /** After an apply: makes the project if need be, and moves the resources to it. Safe to repeat. Returns the project as it is now. */
  placeInProject?(ctx: TargetContext): Promise<ProjectSettings>;
  /** Provider credentials for the Terraform process. */
  env(credentials: StoredCredentials): Record<string, string>;
  /** More of them, for a sign-in that is good for a short time only: asked for just before each run. All of it is secret. */
  session?(credentials: StoredCredentials): Promise<Record<string, string>>;
  secretsOf(credentials: StoredCredentials): string[];
  /** After a destroy: removes what prepare() made outside Terraform. Best effort. */
  cleanup(ctx: TargetContext): Promise<void>;
  /** How to sign in once the machine is up. */
  ssh(record: DeploymentRecord): { host: string; port: number; user: string };
  /** Plain names for resource types, such as { aws_instance: "Server" }. */
  resourceLabels: Record<string, string>;
  pricingUrl: string | null;
  /** The commands (run over SSH) that print the first-boot log. null when the log is Terraform's. */
  bootLogCommand: string | null;
}

// --- SSH and the steps after apply -----------------------------------------

export interface SshTarget {
  host: string;
  port: number;
  user: string;
  auth: { privateKey: string; passphrase?: string } | { password: string };
  /** Refuse any other host key. null accepts the first and reports it through onHostKey. */
  hostKey: string | null;
  onHostKey?: (fingerprint: string) => void;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface Ssh {
  /** Connects, runs one command, disconnects. Throws DeployError on connection failure. */
  exec(target: SshTarget, command: string, options?: ExecOptions): Promise<ExecResult>;
}
export interface ExecOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  /** What the command reads. */
  input?: Readable;
  /** Gets what the command prints, instead of ExecResult.stdout. Ended with it. */
  output?: Writable;
}

// --- Backups ---------------------------------------------------------------

/** What the first file in a backup, backup.json, says about it. No secrets, but the data beside it has the server's own. */
export interface BackupContents {
  format: 1;
  product: ProductId;
  productName: string;
  domain: string;
  target: TargetId;
  createdAt: string;
  repository: string;
  branch: string;
  /** What made the data: nothing older may read it. null for an image that the user chose. */
  commit: string | null;
  settings: DeploymentSettings;
  /** It has a copy of a database that was not on the server, of this kind. */
  database: DatabaseEngine | null;
  /** It has a copy of the files in a bucket. */
  files: boolean;
  /** Made for a move: also a copy of what the two above leave out, a database on the server or of the user's own, or such files. */
  moving?: { database: DatabaseEngine | null; files: boolean };
}
export interface Backup extends BackupContents {
  id: string;
  bytes: number;
}

/** The backups that the Deployer keeps. Each is a .tar.gz with backup.json, data/ and, as far as they were elsewhere, database.dump and files/. */
export interface Backups {
  /** The newest first. */
  list(): Backup[];
  get(id: string): Backup | null;
  /** Keeps what `fill` writes, after it has read all of it again from the disk. Throws DeployError, and keeps nothing, when it is not a whole backup. */
  add(fill: (out: Writable) => Promise<void>, onBytes?: (bytes: number) => void): Promise<Backup>;
  /** The file, as saved elsewhere. */
  open(id: string): Readable;
  remove(id: string): void;
}

/** Copies the data of a product off its server and onto another. Both throw DeployError. */
export interface Copier {
  /**
   * `keepStopped`: the product stays stopped after a copy that worked. Otherwise, and after any failure, it starts again. `running`: whether it did.
   * It throws when the server can't say, such as when the connection is lost. `problem`: the server could not make the copy.
   */
  backUp(input: { ssh: SshTarget; product: Product; contents: BackupContents; keepStopped: boolean; out: Writable; signal: AbortSignal }): Promise<{ running: boolean; problem: DeployError | null }>;
  /** Puts the data in the place of the server's own, and leaves the product stopped. Safe to repeat. `move`: where the settings of the server say now. */
  restore(input: { ssh: SshTarget; product: Product; contents: BackupContents; source: Readable; signal: AbortSignal; move?: Moving & { to: Places } }): Promise<void>;
  /** Whether the server gets into a database and a storage of the user's own, may do there what a move does, and finds them empty. Throws DeployError. */
  tryPlaces(input: { ssh: SshTarget; product: Product; database: { engine: DatabaseEngine; values: Record<string, string | undefined> } | null; storage: Record<string, string | undefined> | null; signal: AbortSignal }): Promise<void>;
}

export interface ServerOnboarding {
  /**
   * `server` target: sign in with the user's password or key, check the machine (Linux, systemd,
   * root or passwordless sudo, free ports 80 and 443, memory) and install the app's public key.
   */
  connect(input: {
    credentials: Extract<Credentials, { target: "server" }>;
    /** Contents of the picked key file, when that is the auth. */
    privateKey?: string;
    appKey: KeyPair;
    product: Product;
  }): Promise<ConnectOutcome & { hostKey?: string }>;
  /**
   * Stops the product's containers and leaves its data, then takes the app's public key off the
   * server again. Awaits `beforeChange` once signed in, before anything is stopped.
   */
  stopServer(target: SshTarget, product: Product, publicKey: string, beforeChange: () => Promise<void>): Promise<void>;
  /** Lets `key` sign in as well, and makes sure that it can. Safe to repeat. */
  addKey(target: SshTarget, key: KeyPair): Promise<void>;
  /** Takes a public key off the server, whatever comment it has there. Throws DeployError when it is still there. Safe to repeat. */
  dropKey(target: SshTarget, publicKey: string): Promise<void>;
}

export interface FinishUpdate {
  publicIp: string;
  dnsState: "waiting" | "proxied" | "resolved" | "wrong";
  dnsFound: string[];
  installState: "pending" | "active" | "done" | "failed";
  installLines: string[];
  siteState: "pending" | "active" | "done" | "failed";
  setupUrl: string | null;
}

/** What the site is and where, and so whose answers at its name count. */
export interface Site {
  /** What answers there. */
  product: Product;
  domain: string;
  publicIp: string;
  /**
   * The name must resolve to publicIp or to Cloudflare's proxy (clouds). Without it (a server the user has, perhaps behind a
   * proxy), another address also counts once the server itself holds a certificate for the domain.
   */
  exactAddress: boolean;
}

/** Where a name leads: `unknown` when nobody could say. */
export type ProxyLead = "proxy" | "elsewhere" | "unknown";

export interface Finisher {
  /**
   * Follows a new machine until the site answers: DNS, boot log, setup link, certificate, health.
   * Calls onUpdate on every change. Resolves when the product's health address answers 200 and the name
   * leads to this machine (see Site); throws DeployError when the install failed or a wait ran out;
   * stops on `signal`.
   */
  follow(input: Site & {
    /** The firewall lets only Cloudflare and this computer in. */
    limited?: boolean;
    ssh: SshTarget;
    bootLogCommand: string | null;
    /** Run the installed bootstrap.sh again first, and follow that run's log instead. */
    rerunInstall: boolean;
    /**
     * Bring this script to a server that runs already, and follow its run. The old version answers meanwhile, so only the server can say that
     * it is done: without SSH this fails.
     */
    script?: string;
    signal: AbortSignal;
    onUpdate: (u: FinishUpdate) => void;
  }): Promise<void>;
  /** Reads the newest setup link; with `restart`, restarts the product first. null: owner exists. */
  setupLink(ssh: SshTarget, site: Site, restart: boolean): Promise<string | null>;
  /** The public IPv4 address a server is reached at, asked from the server itself; null when unknown. */
  serverIpv4(ssh: SshTarget): Promise<string | null>;
  /** This computer's public IPv4 address. */
  publicIpv4(): Promise<string>;
  /** Whether the public name leads to Cloudflare's proxy and nowhere else. */
  proxyLead(domain: string): Promise<ProxyLead>;
  /** Whether the site answers at Cloudflare, whatever address this computer remembers. Tries for about a minute. */
  opensThroughProxy(site: Pick<Site, "domain" | "product">, signal?: AbortSignal): Promise<boolean>;
  /**
   * Waits, for as long as it takes, until the site has opened through Cloudflare for so long that nobody
   * should remember an older address any more.
   */
  settledBehindProxy(site: Pick<Site, "domain" | "product">, signal: AbortSignal): Promise<void>;
}

export type { Choice, WorkosAddress };
