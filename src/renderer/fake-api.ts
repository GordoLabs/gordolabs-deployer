// An in-memory DeployerApi for tests and for looking at the screens in a browser (?preview=1). It
// keeps the contract's rules: stages move on their own, and calls are refused in the wrong stage.
import { DEPLOYER_BRANCH, DEPLOYER_REPOSITORY } from "../shared/release";
import { answerField, OLDER_FIELD } from "../shared/contract";
import type {
  AppInfo, BackupView, Choice, Credentials, DeployerApi, DeploymentSettings, DeploymentView, DnsHost, DnsProviderId, DnsZone, DraftmeshView, FieldErrors, Finishing, LinkId, PlanReview, ProgressStep,
  Result, SavedKeys, SettingsInput, SourceInput, SourceView, Stage, TargetId, TargetOptions, Usage, UserError,
} from "../shared/contract";
import { movingTo } from "../shared/moves";
import { startingWith } from "../shared/suggest";
import { drawOverview } from "../handbook/drawing";
import { CATALOG, DEPLOYER, DRAFTMESH, infoOf, parseProduct, type Product } from "../products";
import type { AiTools, AutoUpdates, Arrival, Me, Updates } from "../shared/server-contract";
import type { ServerSession } from "./screens/people";

export interface FakeOptions {
  /** The DraftMesh does not let apps create workspaces. */
  oldDraftmesh?: boolean;
  edition?: AppInfo["edition"];
  source?: Partial<SourceView>;
  /** Products that were added before. */
  products?: Product[];
  /** What the next look at the source finds: a newer commit, or a problem. */
  found?: Partial<SourceView>;
  /** Milliseconds between automatic transitions. */
  tick?: number;
  deployments?: DeploymentView[];
  backups?: BackupView[];
  /** The next backup ends with this. */
  backupProblem?: UserError;
  awsProfiles?: string[];
  canRemember?: boolean;
  zones?: Choice[];
  /** What the finishing step finds for DNS. */
  dns?: "resolved" | "waiting" | "proxied" | "wrong";
  /** The domains at every DNS provider the app connects to. */
  dnsZones?: DnsZone[];
  /** Whose name servers a domain uses. */
  detected?: DnsProviderId | "other" | null;
  /** Why the projects in the account can't be listed. */
  projectsProblem?: UserError;
  /** The next write, or delete, of the address record at a DNS provider fails with this error. */
  dnsError?: UserError;
  /** What other deployments use, for every cloud account and DNS provider. */
  savedKeys?: SavedKeys;
  /** Fails the next apply with this error. */
  applyError?: UserError;
  /** Stops the next delete part-way with this error. */
  destroyError?: UserError;
  /** The next delete finds nothing in the account, or cannot reach the user's own server. */
  gone?: boolean;
  /** The fingerprint a server's address had before: its identity has changed. */
  previousFingerprint?: string;
}

export interface FakeApi extends DeployerApi {
  /** Every call, in order, with its arguments. */
  calls: { method: string; args: unknown[] }[];
  /** Replaces part of a deployment and tells the listeners. */
  patch(id: string, change: Partial<DeploymentView>): void;
}

const COMMIT = "a1b2c3d4".repeat(5);
const STAGED = "b2c3d4e5".repeat(5);
const IP = "203.0.113.10";
export const FAKE_FINGERPRINT = "SHA256:q8Yw2nT0fJx7bVd4LkMzR1sHcPgAeU5oWi9tXyE3KjN";

const fail = (title: string, hint: string, fields?: FieldErrors): Result<never> =>
  ({ ok: false, error: { title, hint }, ...(fields ? { fields } : {}) });
const done: Result<null> = { ok: true, value: null };

const size = (value: string, cpu: number, gb: number, monthlyUsd?: number): Choice => ({
  value, label: `${gb} GB memory`, detail: `${cpu} vCPU`, memoryMb: gb * 1024, vcpus: cpu,
  ...(monthlyUsd === undefined ? {} : { monthlyUsd }),
});

function optionsFor(target: TargetId, region: string | undefined, zones: Choice[]): TargetOptions {
  const none: TargetOptions = {
    regions: [], zones: [], sizes: [], dnsZones: [], databases: [], defaults: { region: "", zone: "", size: "" }, projects: null, dnsNotice: null, notices: [],
  };
  switch (target) {
    case "digitalocean":
      return {
        ...none,
        regions: [
          { value: "nyc3", label: "New York 3" }, { value: "sfo3", label: "San Francisco 3" },
          { value: "ams3", label: "Amsterdam 3" }, { value: "fra1", label: "Frankfurt 1" },
          { value: "sgp1", label: "Singapore 1" },
        ],
        sizes: [
          size("s-1vcpu-2gb", 1, 2, 12), size("s-2vcpu-4gb", 2, 4, 24), size("s-4vcpu-8gb", 4, 8, 48),
          size("s-8vcpu-16gb", 8, 16, 96), size("s-8vcpu-32gb-amd", 8, 32, 168),
        ],
        dnsZones: zones,
        databases: [size("db-s-1vcpu-1gb", 1, 1), size("db-s-2vcpu-4gb", 2, 4), size("db-s-4vcpu-8gb", 4, 8)],
        defaults: { region: "nyc3", zone: "", size: "s-2vcpu-4gb" },
        projects: { choices: [{ value: "p-docs", label: "Docs" }, { value: "p-first", label: "first-project" }], usual: { value: "p-first", label: "first-project" } },
      };
    case "aws":
      return {
        ...none,
        regions: [
          { value: "us-east-1", label: "N. Virginia (us-east-1)" }, { value: "eu-west-1", label: "Ireland (eu-west-1)" },
        ],
        sizes: [size("t3.small", 2, 2), size("t3.medium", 2, 4), size("t3.large", 2, 8), size("t3.xlarge", 4, 16), size("m6i.2xlarge", 8, 32)],
        dnsZones: zones.map((z, i) => ({ value: `Z0EXAMPLE${i}`, label: z.label })),
        databases: [size("db.t4g.micro", 2, 1), size("db.t4g.small", 2, 2), size("db.t4g.medium", 2, 4), size("db.t4g.large", 2, 8)],
        defaults: { region: "us-east-1", zone: "", size: "t3.medium" },
        projects: { choices: [{ value: "Website", label: "Website" }], usual: null },
      };
    case "azure":
      return {
        ...none,
        regions: [
          { value: "eastus2", label: "East US 2", detail: "eastus2" }, { value: "westeurope", label: "West Europe", detail: "westeurope" },
        ],
        sizes: [size("Standard_B2als_v2", 2, 4), size("Standard_B2as_v2", 2, 8), size("Standard_B4as_v2", 4, 16), size("Standard_B8as_v2", 8, 32)],
        dnsZones: zones.map((z) => ({ value: `dns/${z.label}`, label: z.label, detail: "dns" })),
        databases: [size("B_Standard_B1ms", 1, 2), size("B_Standard_B2s", 2, 4), size("B_Standard_B2ms", 2, 8)],
        defaults: { region: "eastus2", zone: "", size: "Standard_B2als_v2" },
      };
    case "gcp": {
      const chosen = region || "us-central1";
      return {
        ...none,
        regions: [
          { value: "us-central1", label: "Iowa (us-central1)" }, { value: "europe-west1", label: "Belgium (europe-west1)" },
        ],
        zones: ["b", "c", "d"].map((z) => ({ value: `${chosen}-${z}`, label: `${chosen}-${z}` })),
        sizes: [size("e2-medium", 2, 4), size("e2-standard-2", 2, 8)],
        dnsZones: zones.map((z) => ({ value: z.label.replaceAll(".", "-"), label: z.label })),
        databases: [size("db-custom-1-3840", 1, 3.75), size("db-custom-2-7680", 2, 7.5), size("db-custom-4-15360", 4, 15)],
        defaults: { region: "us-central1", zone: `${chosen}-b`, size: "e2-medium" },
      };
    }
    case "server":
      return none;
  }
}

const RESOURCES: Record<TargetId, string[]> = {
  digitalocean: ["Server", "Data disk", "Fixed address", "Firewall"],
  aws: ["Private network", "Server", "Data disk", "Fixed address", "Firewall"],
  azure: ["Resource group", "Private network", "Server", "Data disk", "Fixed address", "Firewall"],
  gcp: ["Server", "Data disk", "Fixed address", "Firewall rules"],
  server: ["DraftMesh on your server"],
};

const at = (seconds: number): string => new Date(Date.UTC(2026, 0, 15, 10, 0, seconds)).toISOString();
const steps = (labels: string[], active: number, state: "active" | "failed" = "active"): ProgressStep[] =>
  labels.map((label, i) => ({
    id: `s${i}`, label, state: i < active ? "done" : i === active ? state : "pending",
    ...(i <= active ? { log: [
      { at: at(i * 20), text: `${label}: started` }, { at: at(i * 20 + 5), text: `${label}: still working (5 s)` },
      ...(i < active ? [{ at: at(i * 20 + 7), text: `${label}: done` }] : state === "failed" ? [{ at: at(i * 20 + 7), text: `${label}: stopped` }] : []),
    ] } : {}),
    ...(i < active ? { note: `${7 + i * 5} s` } : {}),
  }));
const planSteps = (active: number) => steps(planLabels, active).map((s, i) => ({ ...s, id: ["check", "tools", "plan"][i]! }));
const planLabels = ["Check your account", "Prepare the deployment tools", "Work out what to create"];
const applyLabels = (target: TargetId) =>
  target === "server" ? ["Sign in to your server", "Install DraftMesh"] : RESOURCES[target].map((r) => `Create the ${r.toLowerCase()}`);

const LOG = [
  "Installing system updates", "Installing the container engine", "Mounting the data disk",
  "Fetching the DraftMesh source", "Building DraftMesh (this takes several minutes)", "Starting DraftMesh",
];
const finishing = (change: Partial<Finishing> = {}): Finishing => ({
  publicIp: IP,
  dns: { automatic: false, host: null, problem: null, state: "waiting", found: [], log: [{ at: at(0), text: "Looked up docs.example.com: no address yet." }] },
  install: { state: "active", lines: LOG.slice(0, 2) },
  site: { state: "pending", log: [] },
  restore: null,
  setupLinkReady: false,
  ...change,
});

/** An added product that asks questions and leaves sign-in alone. */
export const TRACKER = parseProduct({
  format: 1, id: "tracker", name: "Example Tracker", summary: "Keeps a list of what is broken.", exampleDomain: "issues.example.com", health: "/healthz",
  install: { compose: "deploy/server.yaml", service: "api", port: 8080, generate: ["DB_PASSWORD"] },
  questions: [
    { id: "email", env: "OWNER_EMAIL", label: "Your email address", type: "email", hint: "You sign in with it." },
    { id: "password", env: "OWNER_PASSWORD", label: "Your password", type: "password", minLength: 12 },
  ],
});
/** One that can keep its data elsewhere. */
export const LIBRARY = parseProduct({
  format: 1, id: "library", name: "Example Library", summary: "Keeps what people upload.", data: "Your uploads", exampleDomain: "library.example.com", health: "/healthz",
  install: { compose: "compose.yaml", service: "web", port: 8080 },
  database: { engines: ["postgres", "mysql"], compose: "compose.database.yaml", env: { DATABASE_URL: "{url}?sslmode={sslmode}" }, own: { service: "db", folder: "postgres" },
    dynamodb: { tables: [{ name: "items", key: { name: "id", type: "S" }, sort: { name: "at", type: "N" }, expires: "until", indexes: [{ name: "by-owner", key: { name: "owner", type: "S" } }] }], env: { DYNAMODB_PREFIX: "{prefix}", DYNAMODB_KEY: "{accessKeyId}", DYNAMODB_SECRET: "{secretAccessKey}" } } },
  storage: { purpose: "Pictures and attachments that people upload.", folders: { uploads: "uploads" }, env: { S3_BUCKET: "{bucket}", S3_KEY: "{accessKeyId}", S3_SECRET: "{secretAccessKey}" } },
});
const INFO = new Map([DRAFTMESH, DEPLOYER, TRACKER, LIBRARY].map((product) => [product.id, infoOf(product)]));

const PUBLIC_SOURCE: SourceView = {
  product: "draftmesh",
  repository: "https://github.com/GordoLabs/draftmesh_oss", branch: "main", isDefault: true, token: "none", commit: COMMIT,
  checkedAt: "2026-01-15T10:00:00.000Z", problem: null,
};

const BLANK: DeploymentSettings = {
  domain: "", name: "draftmesh", region: "", zone: "", size: "", diskGb: 20, project: null, dnsZone: "", dnsHost: null, onlyCloudflare: true,
  signIn: { kind: "builtin" }, image: { kind: "release" }, allowedNetworks: [], answers: {}, email: null, database: null, storage: null,
};

export function fakeView(change: Partial<DeploymentView> = {}): DeploymentView {
  return {
    id: "d1", environment: null, usage: null, product: "draftmesh", about: INFO.get(change.product ?? "draftmesh")!, answered: [], target: "digitalocean", stage: "draft", createdAt: "2026-01-15T10:00:00.000Z",
    settings: BLANK, hasClientSecret: false, credentials: "missing", accountLabel: null, hasResources: false, move: null, keyDue: false, off: null, turning: null, updating: false, canTurnOff: change.diskFixed === true && (change.target !== "server"), canBackUp: change.stage === "ready" && change.product !== "deployer" && change.settings?.database?.kind !== "dynamodb", restoring: null, rebuilds: change.off === "off" && (change.target ?? "digitalocean") === "digitalocean",
    dnsConnected: [], ownsDnsRecord: false, dnsLeft: [],
    url: "", progress: [], review: null, finishing: null, error: null, problem: null, removalFailed: false,
    canAbandon: false, canDiscard: false, diskFixed: false, dataFixed: false, dataMoves: change.diskFixed && change.settings ? { database: change.settings.database, storage: change.settings.storage } : null, dataServers: [], dataServer: null, sharesData: [], sshOpen: false, webLimit: null, canLimitWeb: change.target !== "server", canSetProject: change.target === undefined || change.target === "digitalocean" || change.target === "aws",
    releaseCommit: COMMIT, repository: PUBLIC_SOURCE.repository, branch: PUBLIC_SOURCE.branch, ownSource: null, upgradeAvailable: false, ...change,
  };
}

const startOf = (target: TargetId, product: string, usage: Usage | undefined): DeploymentSettings =>
  (usage ? { ...BLANK, ...startingWith(usage, INFO.get(product)!, target) } : BLANK);

const settled: Partial<DeploymentView> = {
  settings: { ...BLANK, domain: "docs.example.com", region: "nyc3", size: "s-2vcpu-4gb" },
  credentials: "session", accountLabel: "Example team", url: "https://docs.example.com",
};
const FAILURE: UserError = {
  title: "DigitalOcean could not create the server.",
  hint: "This region has no servers of that size left right now. Choose another region or size, then try again.",
  detail: "Error: creating Droplet: 422 size is not available in this region",
};
export const DNS_FAILURE: UserError = {
  title: "Cloudflare did not accept these sign-in details.",
  hint: "Check that you copied all of it and that it has not expired, or create a new one and connect again.",
};
const CLOUDFLARE: DnsHost = { provider: "cloudflare", zone: { id: "zone-1", name: "example.com" }, proxied: true };
const withDns: Partial<DeploymentView> = { settings: { ...settled.settings!, dnsHost: CLOUDFLARE }, dnsConnected: ["cloudflare"] };
const dnsLeftError = (domain: string): UserError => ({
  title: "The server is deleted, but its address record is not.",
  hint: `The A record for ${domain} at Cloudflare still leads to ${IP}. Delete it there, or connect again and let the app try once more.`,
});
const REMOVAL_FAILURE: UserError = {
  title: "Not everything could be deleted.", hint: "Check your internet connection, then try again to delete the rest.",
};
const VANISHED: UserError = {
  title: "Nothing of this deployment was found in the connected account.",
  hint: "Nothing was deleted. If you already deleted the server in your provider's console, remove the deployment from the list.",
};
const UNREACHABLE: UserError = { title: "The server cannot be reached.", hint: "Check that it is running, then try again." };
const created = (credentials: DeploymentView["credentials"]): Partial<DeploymentView> =>
  ({ ...settled, credentials, hasResources: true, sshOpen: true });
const finished = finishing({
  dns: { automatic: false, host: null, problem: null, state: "resolved", found: [], log: [] }, install: { state: "done", lines: LOG },
  site: { state: "done", log: [] }, setupLinkReady: true,
});

export const fakeBackup = (change: Partial<BackupView> = {}): BackupView => ({
  id: "b1", product: "draftmesh", productName: "DraftMesh", domain: "docs.example.com", target: "digitalocean", createdAt: "2026-01-15T10:00:00.000Z", bytes: 148_000_000,
  repository: PUBLIC_SOURCE.repository, branch: PUBLIC_SOURCE.branch, without: [], neededBy: null, ...change,
});
/** What the page of backups shows in a browser. */
export const PREVIEW_BACKUPS = [
  fakeBackup(), fakeBackup({ id: "b2", product: "library", productName: "Example Library", domain: "library.example.com", target: "aws", createdAt: "2026-01-09T16:30:00.000Z", bytes: 3_400_000_000, without: ["database"] }),
];
const BACKUP_STEPS = ["Reaching the server", "Copying the data"];

const OFF_STEPS = ["Checking your account", "Shutting down", "Deleting the server, and keeping its disk and address"];

/** The states ?stage= can open. */
const DEPLOYER_SERVER: Partial<DeploymentView> = {
  product: "deployer", url: "https://deploy.example.com",
  settings: { ...settled.settings!, domain: "deploy.example.com", name: "draftmesh-deployer", allowedNetworks: ["203.0.113.0/24"] },
};

export const PREVIEWS: Record<string, () => DeploymentView[]> = {
  "move-waiting": () => [fakeView({ ...created("session"), stage: "moved", move: { to: "https://deploy.example.com", state: "waiting", silent: false } })],
  "move-silent": () => [fakeView({ ...created("session"), stage: "moved", move: { to: "https://deploy.example.com", state: "sending", silent: true } })],
  moved: () => [fakeView({ ...created("missing"), stage: "moved", move: { to: "https://deploy.example.com", state: "done", silent: false } })],
  "key-due": () => [fakeView({ ...created("missing"), stage: "ready", diskFixed: true, finishing: { ...finished, setupLinkReady: false }, keyDue: true })],
  "deployer-address": () => [fakeView({ product: "deployer", credentials: "session", accountLabel: "Example team" })],
  "deployer-review": () => [fakeView({ ...settled, ...DEPLOYER_SERVER, stage: "review", canDiscard: true, review: reviewFor("digitalocean", true) })],
  "deployer-finishing": () => [fakeView({ ...created("session"), ...DEPLOYER_SERVER, stage: "finishing", diskFixed: true, finishing: finishing() })],
  "deployer-ready": () => [fakeView({ ...created("session"), ...DEPLOYER_SERVER, stage: "ready", diskFixed: true, finishing: finished, upgradeAvailable: true })],
  "tracker-questions": () => [fakeView({ product: "tracker", ...settled, stage: "draft", settings: { ...settled.settings!, domain: "issues.example.com" } })],
  "library-draft": () => [fakeView({ product: "library", ...settled, target: "aws", stage: "draft", dataServers: [{ id: "git", name: "git.example.com", engine: "postgres", region: "us-east-1" }], settings: { ...settled.settings!, domain: "library.example.com", region: "us-east-1", size: "t3.medium" } })],
  "library-move": () => [fakeView({
    ...created("session"), product: "library", target: "aws", url: "https://library.example.com", stage: "review", canDiscard: true, diskFixed: true,
    settings: { ...settled.settings!, domain: "library.example.com", region: "us-east-1", size: "t3.medium", database: { kind: "managed", size: "db.t4g.micro" }, storage: { kind: "managed" } },
    dataMoves: { database: null, storage: null }, review: { ...reviewFor("aws", false)!, create: [{ label: "Managed database", count: 1 }, { label: "Bucket", count: 1 }], moves: { database: true, files: true } },
  })],
  "library-ready": () => [fakeView({
    ...created("session"), product: "library", target: "aws", url: "https://library.example.com", stage: "ready", diskFixed: true, finishing: { ...finished, setupLinkReady: false },
    settings: { ...settled.settings!, domain: "library.example.com", region: "us-east-1", size: "t3.medium", database: { kind: "managed", size: "db.t4g.micro" }, storage: { kind: "managed" } },
  })],
  "tracker-ready": () => [fakeView({
    ...created("session"), product: "tracker", url: "https://issues.example.com", stage: "ready", diskFixed: true, answered: ["password"],
    settings: { ...settled.settings!, domain: "issues.example.com", name: "tracker", answers: { email: "you@example.com" } }, finishing: { ...finished, setupLinkReady: false },
  })],
  production: () => [
    fakeView({ ...created("session"), environment: "production", stage: "ready", diskFixed: true, finishing: finished, upgradeAvailable: true }),
    fakeView({ ...created("session"), id: "d2", environment: "staging", stage: "ready", releaseCommit: STAGED, settings: { ...settled.settings!, domain: "docs.staging.example.com" }, url: "https://docs.staging.example.com" }),
    fakeView({ ...created("session"), id: "d3", environment: "dev", stage: "ready", settings: { ...settled.settings!, domain: "docs.dev.example.com" }, url: "https://docs.dev.example.com" }),
  ],
  welcome: () => [],
  home: () => [
    fakeView({ ...created("missing"), stage: "ready", diskFixed: true }),
    fakeView({ id: "d2", target: "aws", ...settled, stage: "failed", error: FAILURE, settings: { ...BLANK, domain: "wiki.example.com" } }),
    fakeView({ id: "d3", target: "server" }),
  ],
  connect: () => [fakeView()],
  "connect-saved": () => [fakeView()],
  "connect-replace": () => [fakeView({ credentials: "remembered", accountLabel: "Example team" })],
  "connect-aws": () => [fakeView({ target: "aws" })],
  "connect-azure": () => [fakeView({ target: "azure" })],
  "connect-gcp": () => [fakeView({ target: "gcp" })],
  "connect-server": () => [fakeView({ target: "server" })],
  address: () => [fakeView({ credentials: "session", accountLabel: "Example team" })],
  server: () => [fakeView({ credentials: "session", accountLabel: "Example team", settings: { ...BLANK, domain: "docs.example.com" } })],
  draft: () => [fakeView(settled)],
  planning: () => [fakeView({ ...settled, stage: "planning", progress: planSteps(1) })],
  review: () => [fakeView({ ...settled, stage: "review", canDiscard: true, review: reviewFor("digitalocean", false) })],
  replace: () => [fakeView({ ...created("session"), stage: "review", canDiscard: true, diskFixed: true, review: reviewFor("digitalocean", true) })],
  update: () => [fakeView({ ...created("session"), stage: "review", canDiscard: true, diskFixed: true, sshOpen: false, review: updateFor("DraftMesh") })],
  updating: () => [fakeView({ ...created("session"), stage: "finishing", updating: true, diskFixed: true, finishing: finishing() })],
  "update-failed": () => [fakeView({
    ...created("session"), stage: "failed", updating: true, diskFixed: true, error: { title: "The server cannot be reached", hint: "The site may still run as before." },
    finishing: finishing({ install: { state: "failed", lines: [] } }),
  })],
  applying: () => [fakeView({ ...created("session"), stage: "applying", progress: steps(applyLabels("digitalocean"), 2) })],
  finishing: () => [fakeView({ ...created("session"), stage: "finishing", diskFixed: true, finishing: finishing() })],
  "wrong-dns": () => [fakeView({
    ...created("session"), stage: "finishing", diskFixed: true,
    finishing: finishing({ dns: { automatic: false, host: null, problem: null, state: "wrong", found: ["198.51.100.4"], log: [] } }),
  })],
  "proxied-dns": () => [fakeView({
    ...created("session"), ...withDns, stage: "finishing", diskFixed: true,
    finishing: finishing({ dns: { automatic: true, host: CLOUDFLARE, problem: null, state: "proxied", found: ["104.21.5.9"], log: [] } }),
  })],
  "old-dns": () => [fakeView({
    ...created("session"), ...withDns, stage: "ready", diskFixed: true, finishing: finished,
    dnsLeft: [{ provider: "cloudflare", domain: "wiki.example.com" }],
  })],
  "address-dns": () => [fakeView({ ...settled, ...withDns, dnsConnected: [] })],
  "review-dns": () => [fakeView({
    ...settled, ...withDns, stage: "review", canDiscard: true,
    review: { ...reviewFor("digitalocean", false)!, dns: { provider: "cloudflare", domain: "docs.example.com", replaces: "198.51.100.4", proxied: true, proxyOnly: false } },
  })],
  "review-workos": () => [fakeView({
    ...settled, stage: "review", canDiscard: true, hasClientSecret: true,
    settings: { ...fakeView().settings, domain: "docs.example.com", signIn: { kind: "workos", clientId: "client_example", organizationId: "org_example", joinRole: "editor", authkitDomain: "example.authkit.app", name: "WorkOS" } },
    review: { ...reviewFor("digitalocean", false)!, workos: {
      add: [
        { kind: "redirect", uri: "https://docs.example.com/auth/callback" },
        { kind: "signOut", uri: "https://docs.example.com/auth/login?signed_out=1" },
      ],
      byHand: [{ kind: "ai", uri: "https://docs.example.com/mcp" }],
    } },
  })],
  "dns-problem": () => [fakeView({
    ...created("session"), ...withDns, stage: "finishing", diskFixed: true,
    finishing: finishing({ dns: { automatic: true, host: CLOUDFLARE, problem: DNS_FAILURE, state: "waiting", found: [], log: [] } }),
  })],
  "dns-left": () => [fakeView({
    ...settled, ...withDns, stage: "failed", dnsLeft: [{ provider: "cloudflare", domain: "docs.example.com" }], error: dnsLeftError("docs.example.com"),
  })],
  ready: () => [fakeView({ ...created("session"), stage: "ready", diskFixed: true, finishing: finished, upgradeAvailable: true })],
  ...Object.fromEntries((["off", "unavailable", "waiting", "connect", "changing", "stuck", "on", "unsure", "outdated", "bypassed", "opening"] as const).map((webLimit) => [
    `limit-${webLimit}`, () => [fakeView({ ...created("session"), ...withDns, stage: "ready", diskFixed: true, finishing: finished, webLimit })],
  ])),
  "backing-up": () => [fakeView({ ...created("session"), stage: "applying", turning: "backup", diskFixed: true, progress: steps(BACKUP_STEPS, 1).map((step, i) => (i === 1 ? { ...step, note: "148 MB" } : step)) })],
  restoring: () => [fakeView({
    ...created("session"), stage: "finishing", diskFixed: true, restoring: { domain: "docs.example.com", createdAt: "2026-01-15T10:00:00.000Z", moving: false },
    finishing: { ...finished, setupLinkReady: false, restore: { state: "active", log: [{ at: at(0), text: "Sending the backup of docs.example.com to the server (148 MB)." }] } },
  })],
  off: () => [fakeView({ ...created("session"), stage: "off", off: "off", diskFixed: true })],
  "off-partly": () => [fakeView({
    ...created("session"), stage: "off", off: "partly", diskFixed: true, problem: { title: "DigitalOcean could not be reached.", hint: "Check your internet connection, then try again." },
  })],
  "off-database": () => [fakeView({
    ...created("session"), product: "library", target: "aws", url: "https://library.example.com", stage: "off", off: "off", diskFixed: true,
    settings: { ...settled.settings!, domain: "library.example.com", region: "us-east-1", size: "t3.medium", database: { kind: "managed", size: "db.t4g.micro" }, storage: { kind: "managed" } },
  })],
  "library-google": () => [fakeView({
    product: "library", ...settled, target: "gcp", stage: "draft", accountLabel: "Project example-project",
    settings: { ...settled.settings!, domain: "library.example.com", region: "us-central1", zone: "us-central1-b", size: "e2-medium", database: { kind: "managed", size: "db-custom-1-3840" }, storage: { kind: "managed" } },
  })],
  "off-google": () => PREVIEWS["library-google"]!().map((view) => ({ ...view, ...created("session"), stage: "off", off: "off", diskFixed: true, url: "https://library.example.com", product: view.product, settings: view.settings })),
  "turning-off": () => [fakeView({
    ...created("session"), stage: "applying", turning: "off", diskFixed: true, progress: steps(OFF_STEPS, 1),
  })],
  undeployed: () => [fakeView({
    ...created("session"), stage: "ready", diskFixed: true, canDiscard: true, finishing: finished,
    settings: { ...settled.settings!, size: "s-4vcpu-8gb" },
    problem: { title: "Remote access could not be changed.", hint: "Check your internet connection, then try again." },
  })],
  failed: () => [fakeView({ ...created("session"), stage: "failed", error: FAILURE, progress: steps(applyLabels("digitalocean"), 0, "failed") })],
  "failed-plan": () => [fakeView({ ...created("session"), stage: "failed", diskFixed: true, canDiscard: true, error: FAILURE })],
  "failed-install": () => [fakeView({
    ...created("session"), stage: "failed", diskFixed: true, error: { title: "DraftMesh could not be installed.", hint: "Try again." },
    finishing: finishing({ dns: { automatic: false, host: null, problem: null, state: "resolved", found: [], log: [] }, install: { state: "failed", lines: LOG.slice(0, 3) } }),
  })],
  "failed-removal": () => [fakeView({ ...created("session"), stage: "failed", removalFailed: true, diskFixed: true, error: REMOVAL_FAILURE })],
  "failed-removal-server": () => [fakeView({
    ...created("remembered"), target: "server", accountLabel: "root at your server", sshOpen: false, stage: "failed", removalFailed: true,
    canAbandon: true, error: UNREACHABLE,
  })],
  vanished: () => [fakeView({
    ...created("session"), stage: "failed", removalFailed: true, canAbandon: true, diskFixed: true, error: VANISHED,
  })],
  "unreachable-server": () => [fakeView({
    ...created("remembered"), target: "server", accountLabel: "root at your server", sshOpen: false, stage: "ready",
    canAbandon: true, problem: UNREACHABLE,
  })],
  "applying-server": () => [fakeView({
    ...created("remembered"), target: "server", sshOpen: false, stage: "applying", progress: steps(applyLabels("server"), 1),
  })],
  removing: () => [fakeView({ ...created("session"), stage: "removing", progress: steps(["Delete the server", "Delete the data disk"], 0) })],
};

/** A new version, or changed settings, on the server that is there. */
function updateFor(name: string): NonNullable<DeploymentView["review"]> {
  return { ...reviewFor("digitalocean", true)!, change: [{ label: "Firewall", count: 1 }, { label: `${name} on the server`, count: 1 }], replacesMachine: false, inPlace: true };
}

function reviewFor(target: TargetId, replaces: boolean): DeploymentView["review"] {
  return {
    create: replaces ? [] : RESOURCES[target].map((label) => ({ label, count: 1 })),
    change: replaces ? [{ label: "Server", count: 1 }] : [],
    remove: [],
    replacesMachine: replaces,
    inPlace: false,
    resizes: false,
    monthlyUsd: target === "digitalocean" ? 24 : null,
    pricingUrl: target === "aws" || target === "azure" || target === "gcp" ? "https://example.com/pricing" : null,
    dns: null,
    workos: null,
    project: null,
    source: null,
    moves: null,
  };
}

function validate(target: TargetId, s: SettingsInput): FieldErrors {
  const errors: FieldErrors = {};
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s.domain)) errors.domain = "Enter a domain name, such as docs.example.com.";
  if (target !== "server") {
    if (s.region === "") errors.region = "Choose a region.";
    if (s.size === "") errors.size = "Choose a size.";
    if (!(s.diskGb >= 10)) errors.diskGb = "Enter a whole number of GB from 10 to 1000.";
    if (!/^[a-z][a-z0-9-]*$/.test(s.name)) errors.name = "Use lowercase letters, digits and hyphens.";
  }
  if (s.signIn.kind === "oidc") {
    if (!s.signIn.issuer.startsWith("https://")) errors.issuer = "Enter the issuer address. It starts with https://.";
    if (s.signIn.clientId === "") errors.clientId = "Enter the client ID.";
  }
  if (s.signIn.kind === "workos" && s.signIn.clientId === "") errors.clientId = "Enter the client ID.";
  if (s.image.kind === "custom" && s.image.image === "") errors.image = "Enter the image address.";
  return errors;
}

/** What other deployments use, on the screens about it. */
export const PREVIEW_KEYS: Record<string, SavedKeys> = {
  "connect-saved": { offers: [{ from: "d2", account: "Example team", usedBy: ["wiki.example.com"] }], sharedWith: [] },
  "connect-replace": { offers: [], sharedWith: ["wiki.example.com", "issues.example.com"] },
  "address-dns": { offers: [{ from: "d2", account: null, usedBy: ["wiki.example.com"] }], sharedWith: [] },
};

const NO_DRAFTMESH: DraftmeshView = { address: null, workspace: null, savedAt: null, signedInAs: null, waiting: false, problem: null };

export function createFakeApi(options: FakeOptions = {}): FakeApi {
  let draftmesh = NO_DRAFTMESH;
  const tick = options.tick ?? 900;
  const views = new Map((options.deployments ?? []).map((v) => [v.id, v]));
  const changed = new Set<(view: DeploymentView) => void>();
  const removed = new Set<(id: string) => void>();
  const calls: FakeApi["calls"] = [];
  const zones = options.zones ?? [{ value: "example.com", label: "example.com" }];
  const dnsZones = options.dnsZones ?? [CLOUDFLARE.zone];
  let nextId = views.size + 1;
  let backups = options.backups ?? [];
  let { backupProblem } = options;
  let source: SourceView = { ...PUBLIC_SOURCE, ...options.source };
  let added = options.products ?? [];
  const addedSource = (product: string): SourceView => product === "deployer"
    ? { ...source, product, repository: DEPLOYER_REPOSITORY, branch: DEPLOYER_BRANCH, isDefault: true }
    : { ...source, product, repository: `https://github.com/example-org/${product}`, branch: "main", isDefault: false };
  let { applyError, destroyError, dnsError, gone: missing } = options;
  /** Deployments whose site has been up: what a dropped plan goes back to. */
  const sound = new Set([...views.values()].filter((v) => v.stage === "ready").map((v) => v.id));
  /** Another source, until its plan is carried out or dropped. */
  const switches = new Map<string, Pick<DeploymentView, "repository" | "branch" | "releaseCommit" | "ownSource"> & { older: boolean }>();
  /** What the last finished apply deployed: what dropped edits go back to. */
  const deployed = new Map([...views.values()].filter((v) => v.diskFixed).map((v) => [v.id, { settings: v.settings, hasClientSecret: v.hasClientSecret }]));

  const pause = (ticks = 1) => new Promise<void>((resolve) => setTimeout(resolve, tick * ticks));
  const patch = (id: string, change: Partial<DeploymentView>) => {
    const view = views.get(id);
    if (!view) return;
    const next = { ...view, ...change };
    views.set(id, next);
    for (const listener of changed) listener(next);
  };
  const drop = (id: string) => {
    views.delete(id);
    for (const listener of removed) listener(id);
  };
  /** Leaves the plan; edits that were not deployed stay. */
  const settle = (id: string) => {
    if (views.get(id)?.off) return patch(id, { review: null, error: null, canDiscard: false, stage: "off" });
    const base = { review: null, error: null, canDiscard: deployed.has(id) && views.get(id)?.canDiscard === true };
    if (!sound.has(id) && deployed.has(id)) {
      patch(id, base);
      return void runFinish(id);
    }
    patch(id, { ...base, stage: sound.has(id) ? "ready" : views.get(id)?.hasResources ? "failed" : "draft" });
  };
  const gone = fail("This deployment is no longer in the list.", "Go back to your deployments.");
  const wrongStage = fail("This can't be done right now.", "Wait for the current step to finish, then try again.");
  const reconnect = fail("The app is not connected to your account.", "Connect again, then retry.");
  const during = (id: string, stage: Stage) => views.get(id)?.stage === stage;

  const unreadable = ({ repository, branch }: SourceInput) => {
    if (branch.includes("missing")) return fail(`There is no branch "${branch}" in this repository, or it is private.`, "Check both names.");
    return repository.includes("/") ? null : fail("The repository could not be saved.", "Correct the marked fields.", { repository: "Enter owner/name." });
  };
  const ownOf = (common: SourceView, { repository, branch, token }: SourceInput): SourceView =>
    ({ ...common, repository, branch, isDefault: false, token: token ? "saved" : "none", commit: STAGED, checkedAt: new Date().toISOString(), problem: null });

  async function runPlan(id: string, anew = false) {
    for (let i = 0; i < planLabels.length; i++) {
      patch(id, { stage: "planning", progress: planSteps(i), error: null, problem: null, review: null, finishing: null });
      await pause();
      if (!during(id, "planning")) return;
    }
    const view = views.get(id);
    if (!view) return;
    const { dnsHost, domain } = view.settings;
    const dns = dnsHost && !view.ownsDnsRecord ? { provider: dnsHost.provider, domain, replaces: null, proxied: dnsHost.proxied, proxyOnly: false } : null;
    const wanted = view.settings.project;
    const project = wanted && view.target === "digitalocean" ? { name: wanted.name, create: wanted.id === "" } : null;
    patch(id, { stage: "review", progress: [], canDiscard: true, review: { ...(view.hasResources && !anew ? updateFor(view.about.name) : reviewFor(view.target, view.hasResources)!), dns, project, source: sourceChange(view), moves: view.dataMoves && movingTo(view.dataMoves, view.settings) } });
  }

  function sourceChange({ id, repository, branch, releaseCommit }: DeploymentView): PlanReview["source"] {
    const next = switches.get(id);
    return next ? { from: { repository, branch, commit: releaseCommit }, to: { repository: next.repository, branch: next.branch, commit: next.releaseCommit }, older: next.older } : null;
  }

  async function runFinish(id: string) {
    const target = views.get(id)?.target;
    const live = deployed.get(id)?.settings ?? views.get(id)!.settings;
    const automatic = live.dnsZone !== "" || live.dnsHost !== null;
    const dns = options.dns ?? "resolved";
    const base = finishing({ dns: { automatic, host: live.dnsHost, problem: null, state: "waiting", found: [], log: [] } });
    const show = (change: Partial<Finishing>) => patch(id, { stage: "finishing", progress: [], error: null, finishing: { ...base, ...change } });
    if (live.dnsHost && dnsError) {
      base.dns = { ...base.dns, problem: dnsError };
      dnsError = undefined;
      return show({});
    }
    if (live.dnsHost) patch(id, { ownsDnsRecord: true });
    show({});
    await pause(2);
    if (!during(id, "finishing")) return;
    const found = dns === "wrong" ? ["198.51.100.4"] : [];
    base.dns = { automatic, host: live.dnsHost, problem: null, state: dns, found, log: [] };
    base.install = { state: "active", lines: LOG.slice(0, 5) };
    show({});
    await pause(2);
    if (!during(id, "finishing")) return;
    base.install = { state: "done", lines: LOG };
    base.site = { state: "active", log: [] };
    base.setupLinkReady = true;
    show({});
    if (dns !== "resolved") return;
    await pause(2);
    if (!during(id, "finishing")) return;
    base.site = { state: "done", log: [] };
    if (views.get(id)?.restoring) {
      base.setupLinkReady = false;
      show({ restore: { state: "active", log: [] } });
      await pause(2);
      if (!during(id, "finishing")) return;
      patch(id, { restoring: null });
    }
    show({});
    sound.add(id);
    patch(id, {
      stage: "ready", sshOpen: target !== "server",
      webLimit: target === "server" || !live.dnsHost?.proxied ? null : live.onlyCloudflare ? "on" : "off",
    });
  }

  async function runApply(id: string, target: TargetId) {
    const labels = applyLabels(target);
    patch(id, { off: null, rebuilds: false, url: `https://${views.get(id)?.settings.domain}`, canDiscard: false, canAbandon: false });
    for (let i = 0; i < labels.length; i++) {
      patch(id, { stage: "applying", review: null, hasResources: true, progress: steps(labels, i) });
      await pause();
      if (applyError && i === 1) {
        patch(id, { stage: "failed", error: applyError, progress: steps(labels, i, "failed") });
        applyError = undefined;
        return;
      }
    }
    const view = views.get(id);
    if (!view) return;
    deployed.set(id, { settings: view.settings, hasClientSecret: view.hasClientSecret });
    const { older: _older, ...switched } = switches.get(id) ?? { older: false };
    switches.delete(id);
    patch(id, { diskFixed: target !== "server", ...switched });
    await runFinish(id);
  }

  async function runDestroy(id: string) {
    const before = views.get(id)!;
    const server = before.target === "server";
    patch(id, {
      stage: "removing", error: null, problem: null, canAbandon: false, finishing: null, progress: steps(["Delete the server", "Delete the data disk"], 0),
    });
    await pause(2);
    if (missing) {
      missing = false;
      // Nothing was changed on the server, so it goes back to how it was.
      patch(id, server
        ? { ...before, problem: UNREACHABLE, canAbandon: true }
        : { stage: "failed", removalFailed: true, canAbandon: true, canDiscard: false, error: VANISHED, progress: [] });
      return;
    }
    if (destroyError) {
      patch(id, { stage: "failed", removalFailed: true, canAbandon: server, canDiscard: false, error: destroyError, progress: [] });
      destroyError = undefined;
      return;
    }
    if (before.ownsDnsRecord && dnsError) {
      dnsError = undefined;
      const { dnsHost, domain } = before.settings;
      patch(id, {
        stage: "failed", hasResources: false, ownsDnsRecord: false, canDiscard: false, progress: [],
        dnsLeft: [{ provider: dnsHost!.provider, domain }], error: dnsLeftError(domain),
      });
      return;
    }
    drop(id);
  }

  const api: DeployerApi = {
    appInfo: async () => ({
      edition: options.edition ?? "app", version: "0.1.0", platform: "darwin", canRemember: options.canRemember ?? true,
    }),
    products: async () => [DRAFTMESH, DEPLOYER, ...added].map(infoOf),
    listedProducts: async () => [...CATALOG],
    async addProduct({ repository }) {
      await pause();
      if (!repository.includes("/")) return fail("The repository could not be saved.", "Correct the marked fields.", { repository: "Enter owner/name." });
      if (repository.includes("missing")) return fail("This repository has no deployer.json.", "Its developers can add the file.");
      const listed = CATALOG.find((product) => product.repository === repository);
      const product: Product = listed ? { ...TRACKER, id: listed.id, name: listed.name, summary: listed.summary } : TRACKER;
      added = [...added, product];
      return { ok: true, value: infoOf(product) };
    },
    async removeProduct(product) {
      if ([...views.values()].some((view) => view.product === product)) return fail("A deployment still uses this product.", "Delete its servers first.");
      added = added.filter(({ id }) => id !== product);
      return done;
    },
    source: async (product = "draftmesh") => (product === "draftmesh" ? source : addedSource(product)),
    async saveSource({ repository, branch, token }) {
      await pause();
      if (repository.includes("missing")) return fail("There is no such branch, or the repository is private.", "Check both names.");
      if (!repository.includes("/")) return fail("The repository could not be saved.", "Correct the marked fields.", { repository: "Enter owner/name." });
      const isDefault = repository === PUBLIC_SOURCE.repository && branch === PUBLIC_SOURCE.branch;
      source = { ...source, repository, branch, isDefault, token: token ? "saved" : token === undefined ? source.token : "none", problem: null };
      return { ok: true, value: source };
    },
    async checkSource(product = "draftmesh") {
      await pause();
      if (product !== "draftmesh") return addedSource(product);
      source = { ...source, problem: null, checkedAt: new Date().toISOString(), ...options.found };
      for (const view of views.values()) {
        if (view.hasResources && !source.problem && view.settings.image.kind === "release") patch(view.id, { upgradeAvailable: view.releaseCommit !== source.commit });
      }
      return source;
    },
    list: async () => [...views.values()],
    onChange(listener) {
      changed.add(listener);
      return () => void changed.delete(listener);
    },
    onRemoved(listener) {
      removed.add(listener);
      return () => void removed.delete(listener);
    },
    async backUp(id, deleteDomain) {
      const view = views.get(id);
      if (!view) return gone;
      if (view.credentials === "missing") return reconnect;
      if (!view.canBackUp) return wrongStage;
      if (deleteDomain !== undefined && deleteDomain !== view.settings.domain) return fail("The web address does not match.", "Type it exactly as shown.");
      void (async () => {
        for (const i of BACKUP_STEPS.keys()) {
          patch(id, { stage: "applying", turning: "backup", problem: null, error: null, progress: steps(BACKUP_STEPS, i) });
          await pause();
        }
        const problem = backupProblem;
        backupProblem = undefined;
        if (!problem) {
          backups = [fakeBackup({ id: `backup-${nextId++}`, product: view.product, productName: view.about.name, domain: view.settings.domain, target: view.target, createdAt: new Date().toISOString(), repository: view.repository, branch: view.branch }), ...backups];
        }
        patch(id, { stage: "ready", turning: null, progress: [], ...(problem ? { problem } : {}) });
        if (!problem && deleteDomain !== undefined) await runDestroy(id);
      })();
      return done;
    },
    backups: async () => backups,
    saveBackup: async () => done,
    async addBackup() {
      await pause();
      const backup = fakeBackup({ id: `backup-${nextId++}`, domain: "wiki.example.com" });
      backups = [backup, ...backups];
      return { ok: true, value: backup };
    },
    async removeBackup(id) {
      backups = backups.filter((backup) => backup.id !== id);
      return done;
    },
    async create(target, product = "draftmesh", environment, input, usage, backupId) {
      const backup = backups.find(({ id }) => id === backupId);
      const common = product === "draftmesh" ? source : addedSource(product);
      if (input) await pause();
      const problem = input && unreadable(input);
      if (problem) return problem;
      const { repository, branch } = input ?? common;
      const view = fakeView({ id: `d${nextId++}`, target, product, environment: environment ?? null, usage: usage ?? null, settings: backup ? { ...settled.settings!, domain: backup.domain, ...(target === backup.target ? {} : { region: "", size: "" }) } : startOf(target, product, usage), restoring: backup ? { domain: backup.domain, createdAt: backup.createdAt, moving: false } : null, repository, branch, ownSource: input ? ownOf(common, input) : null });
      views.set(view.id, view);
      return { ok: true, value: view };
    },
    pickFile: async (purpose) =>
      purpose === "gcp-key" ? { ref: "file-1", name: "draftmesh-key.json" } : { ref: "file-2", name: "server-key" },
    awsProfiles: async () => options.awsProfiles ?? [],
    googleKey: async () => ({ ok: true, value: { fileName: "deployer-public-key.json", json: "{}" } }),
    async connect(id, credentials: Credentials, remember) {
      if (!views.has(id)) return gone;
      await pause();
      if (credentials.target === "digitalocean" && credentials.token === "bad") {
        return fail("DigitalOcean did not accept this token.", "Check that you copied all of it, or generate a new one.");
      }
      if (credentials.target === "server" && !credentials.acceptedFingerprint) {
        const previous = options.previousFingerprint;
        return { ok: true, value: { kind: "confirmHostKey", fingerprint: FAKE_FINGERPRINT, ...(previous ? { previous } : {}) } };
      }
      const accountLabel = { digitalocean: "Example team", aws: "Account 111122223333", azure: "Example subscription", gcp: "example-project", server: "root at your server" }[credentials.target];
      patch(id, { credentials: remember || credentials.target === "server" ? "remembered" : "session", accountLabel });
      if (during(id, "review")) settle(id);
      return { ok: true, value: { kind: "connected", accountLabel } };
    },
    savedKeys: async (_id, provider) => {
      const { offers, sharedWith } = options.savedKeys ?? { offers: [], sharedWith: [] };
      return { offers: offers.map((o) => ({ ...o, account: provider ? null : o.account })), sharedWith };
    },
    async connectSaved(id, from) {
      if (!views.has(id)) return gone;
      await pause();
      const accountLabel = options.savedKeys?.offers.find((o) => o.from === from)?.account;
      if (!accountLabel) return fail("This saved key is no longer there.", "Go back and connect again, or enter a different key.");
      patch(id, { credentials: "remembered", accountLabel });
      if (during(id, "review")) settle(id);
      return { ok: true, value: { kind: "connected", accountLabel } };
    },
    async options(id, region) {
      const view = views.get(id);
      if (!view) return gone;
      if (view.credentials === "missing") return reconnect;
      const value = optionsFor(view.target, region || view.settings.region, zones);
      const problem = options.projectsProblem;
      return { ok: true, value: problem && value.projects ? { ...value, projects: { choices: [], usual: null, problem } } : value };
    },
    async saveSettings(id, input) {
      const view = views.get(id);
      if (!view) return gone;
      const fields = validate(view.target, input);
      for (const { id: question, type } of view.about.questions) {
        const answer = type === "password" ? input.secretAnswers?.[question] ?? (view.answered.includes(question) ? "saved" : "") : input.answers[question];
        if (!answer) fields[answerField(question)] = "This needs an answer.";
      }
      if (view.about.email?.required && !input.email) fields.email = "Choose a mail service.";
      if (view.diskFixed && input.diskGb !== view.settings.diskGb) fields.diskGb = "The disk can't be changed any more.";
      if (Object.keys(fields).length > 0) return fail("Some settings need attention.", "Check the marked fields.", fields);
      const { clientSecret, secretAnswers = {}, ...settings } = input;
      patch(id, {
        settings, answered: [...new Set([...view.answered, ...Object.keys(secretAnswers)])], canDiscard: view.canDiscard || deployed.has(id), ...(view.hasResources ? {} : { url: `https://${settings.domain}` }),
        ...(clientSecret === undefined ? {} : { hasClientSecret: clientSecret !== "" }),
      });
      if (during(id, "review")) settle(id);
      return { ok: true, value: views.get(id)! };
    },
    detectDns: async (domain) => (domain.endsWith("example.com") ? options.detected ?? null : null),
    async connectDns(id, credentials) {
      const view = views.get(id);
      if (!view) return gone;
      await pause();
      if ("token" in credentials && credentials.token === "bad") return { ok: false, error: DNS_FAILURE };
      patch(id, { dnsConnected: [...new Set([...view.dnsConnected, credentials.provider])] });
      return { ok: true, value: dnsZones };
    },
    async connectDnsSaved(id, provider) {
      const view = views.get(id);
      if (!view) return gone;
      await pause();
      patch(id, { dnsConnected: [...new Set([...view.dnsConnected, provider])] });
      return { ok: true, value: dnsZones };
    },
    async dnsZones(id, provider) {
      return views.get(id)?.dnsConnected.includes(provider) ? { ok: true, value: dnsZones } : reconnect;
    },
    async plan(id, anew) {
      const view = views.get(id);
      if (!view) return gone;
      if (view.credentials === "missing") return reconnect;
      if (view.removalFailed || (view.dnsLeft.length > 0 && !view.hasResources) || !["draft", "failed", "ready", "finishing", "off", "review"].includes(view.stage)) return wrongStage;
      void runPlan(id, anew);
      return done;
    },
    async apply(id) {
      const view = views.get(id);
      if (!view) return gone;
      if (view.stage !== "review") return wrongStage;
      if (view.credentials === "missing") return reconnect;
      void runApply(id, view.target);
      return done;
    },
    async discardPlan(id) {
      if (!views.get(id)?.canDiscard) return wrongStage;
      switches.delete(id);
      patch(id, { ...deployed.get(id), canDiscard: false });
      if (!during(id, "finishing")) settle(id);
      return done;
    },
    async resume(id) {
      if (!during(id, "failed") || views.get(id)?.removalFailed) return wrongStage;
      void runFinish(id);
      return done;
    },
    async updateDns(id) {
      const view = views.get(id);
      if (!view) return gone;
      if (view.dnsLeft.length > 0) {
        if (view.hasResources) patch(id, { dnsLeft: [] });
        else drop(id);
        return done;
      }
      if (!["finishing", "failed"].includes(view.stage)) return wrongStage;
      void runFinish(id);
      return done;
    },
    openSite: async () => done,
    async openSetupLink(id) {
      return views.get(id)?.finishing?.setupLinkReady ? done : fail("There is no setup link yet.", "Get a new link first.");
    },
    async renewSetupLink(id) {
      const view = views.get(id);
      if (!view) return gone;
      if (view.target !== "server" && !view.sshOpen) return fail("This computer can't reach the server.", "Choose Allow this computer, then try again.");
      await pause();
      patch(id, { problem: null, finishing: { ...(view.finishing ?? finished), setupLinkReady: true } });
      return done;
    },
    async setSsh(id, open) {
      const view = views.get(id);
      if (!view) return gone;
      if (view.credentials === "missing") return reconnect;
      patch(id, { stage: "applying", problem: null, progress: steps(["Check the firewall", "Change the firewall"], 1) });
      await pause();
      patch(id, { stage: view.stage, progress: [], sshOpen: open });
      return done;
    },
    async setWebLimit(id, on) {
      const view = views.get(id);
      if (!view) return gone;
      if (view.credentials === "missing") return reconnect;
      patch(id, { webLimit: "changing", problem: null, settings: { ...view.settings, onlyCloudflare: on } });
      await pause();
      patch(id, { webLimit: on ? "on" : "off" });
      return done;
    },
    async upgrade(id) {
      if (views.get(id)?.credentials === "missing") return reconnect;
      patch(id, { upgradeAvailable: false });
      void runPlan(id);
      return done;
    },
    async promote(id, from) {
      if (views.get(id)?.credentials === "missing") return reconnect;
      patch(id, { releaseCommit: views.get(from)!.releaseCommit });
      void runPlan(id);
      return done;
    },
    /** A branch called "old..." is older than every server. */
    async switchSource(id, input, older = false) {
      const view = views.get(id);
      if (!view) return gone;
      await pause();
      const common = view.product === "draftmesh" ? source : addedSource(view.product);
      const { repository, branch } = input === "common" ? common : input;
      const problem = unreadable({ repository, branch });
      if (problem) return problem;
      if (!view.hasResources) {
        patch(id, { repository, branch, ownSource: input === "common" ? null : ownOf(common, input) });
        return done;
      }
      if (view.credentials === "missing") return reconnect;
      const back = branch.startsWith("old");
      if (back && !older) return fail("The data on the server may not fit this version.", "Read the warning, then decide.", { [OLDER_FIELD]: "This branch does not have everything that the server runs now." });
      const releaseCommit = input === "common" ? common.commit! : STAGED;
      switches.set(id, {
        repository, branch, releaseCommit, older: back,
        ownSource: input === "common" ? null : ownOf(common, input),
      });
      void runPlan(id);
      return done;
    },
    async setEnvironment(id, environment) {
      patch(id, { environment });
      return done;
    },
    async turnOff(id) {
      const view = views.get(id);
      if (!view) return gone;
      if (view.credentials === "missing") return reconnect;
      if (!view.canTurnOff || !["ready", "finishing", "failed", "off"].includes(view.stage)) return wrongStage;
      void (async () => {
        const labels = view.target === "digitalocean" ? OFF_STEPS : OFF_STEPS.slice(0, 2);
        for (let i = 0; i < labels.length; i++) {
          patch(id, { stage: "applying", turning: "off", off: "partly", finishing: null, problem: null, error: null, progress: steps(labels, i) });
          await pause();
        }
        patch(id, { stage: "off", turning: null, off: "off", rebuilds: view.target === "digitalocean", progress: [] });
      })();
      return done;
    },
    async turnOn(id) {
      const view = views.get(id);
      if (!view) return gone;
      if (view.credentials === "missing") return reconnect;
      if (view.stage !== "off") return wrongStage;
      void (async () => {
        patch(id, { stage: "applying", turning: "on", problem: null, progress: steps(["Starting the server"], 0) });
        await pause();
        patch(id, { turning: null, off: null, rebuilds: false, progress: [] });
        await runFinish(id);
      })();
      return done;
    },
    async destroy(id, confirmDomain) {
      const view = views.get(id);
      if (!view) return gone;
      if (confirmDomain !== view.settings.domain) return fail("The domain does not match.", "Type it exactly as shown.");
      if (view.credentials === "missing") return reconnect;
      void runDestroy(id);
      return done;
    },
    async forget(id, abandon) {
      const view = views.get(id);
      if (view?.hasResources && view.move?.state !== "done" && !(abandon === true && view.canAbandon)) return fail("This deployment still has a server.", "Delete it first.");
      drop(id);
      return done;
    },
    async moveTo(id, code) {
      await pause();
      if (!code.startsWith("move1.")) return fail("This is not a move code.", `Get one in the web Deployer under "Move a deployment here", and copy all of it.`);
      patch(id, { stage: "moved", move: { to: "https://deploy.example.com", state: "waiting", silent: false } });
      return done;
    },
    async checkMove(id) {
      await pause();
      patch(id, { credentials: "missing", move: { to: "https://deploy.example.com", state: "done", silent: false } });
      return done;
    },
    async takeBack(id) {
      await pause();
      patch(id, { stage: "ready", move: null });
      return done;
    },
    async replaceKey(id) {
      if (views.get(id)?.credentials === "missing") return reconnect;
      patch(id, { stage: "applying", problem: null, progress: steps(["Letting the Deployer reach the server", "Giving the server a new key", "Taking the old key off the server", "Turning off remote access"], 1) });
      await pause();
      patch(id, { stage: "ready", progress: [], keyDue: false, sshOpen: false });
      return done;
    },
    documentation: async () => ({
      ok: true,
      value: {
        name: "deployments-2026-01-15", pages: [{ path: "deployments.md", markdown: "# Our deployments\n" }],
        pictures: [{ name: "overview.png", ...drawOverview("App on one computer", [{ title: "DigitalOcean: Example team", servers: [...views.values()].map((view) => ({ title: view.settings.domain, line: `${view.about.name}, ${IP}` })) }]) }],
      },
    }),
    draftmesh: async () => ({ ...draftmesh }),
    connectDraftmesh: async (address) => {
      const typed = address.trim().replace(/^https:\/\//, "");
      if (!typed.includes(".")) return { ok: false, error: { title: "This is not the address of a DraftMesh.", hint: "Enter the address you open DraftMesh at in your browser. It starts with https://." } };
      draftmesh = { ...draftmesh, address: `https://${typed}`, signedInAs: "Ada Lovelace" };
      return done;
    },
    draftmeshWorkspaces: async () => ({ ok: true, value: { canCreate: !options.oldDraftmesh, workspaces: [{ id: "team", name: "Team" }] } }),
    saveToDraftmesh: async (_pictures, place) => {
      const again = draftmesh.savedAt !== null;
      draftmesh = { ...draftmesh, savedAt: new Date().toISOString(), workspace: draftmesh.workspace ?? (place && "create" in place ? place.create : "Team") };
      return { ok: true, value: { workspace: draftmesh.workspace!, replaced: again ? 1 : 0, kept: again ? ["old.example.com"] : [] } };
    },
    openDraftmesh: async () => done,
    disconnectDraftmesh: async () => {
      draftmesh = NO_DRAFTMESH;
      return done;
    },
    copyText: async () => {},
    openLink: async (_link: LinkId) => {},
    revealFolder: async () => {},
  };

  const recorded = Object.fromEntries(
    Object.entries(api).map(([method, run]) => [
      method,
      (...args: unknown[]) => {
        calls.push({ method, args });
        return (run as (...a: unknown[]) => unknown)(...args);
      },
    ]),
  ) as unknown as DeployerApi;
  return { ...recorded, calls, patch };
}

/** The people of a pretend Deployer server, for the same two uses. */
export function createFakeServer(access: Me["access"] = "owner", updates: Updates | null = {
  repository: "https://github.com/GordoLabs/gordolabs-deployer", branch: "main", commit: "a".repeat(40), newest: "a".repeat(40), checkedAt: "2026-01-15T10:00:00.000Z", problem: null, state: "idle",
}): ServerSession & { calls: { method: string; args: unknown[] }[] } {
  const calls: { method: string; args: unknown[] }[] = [];
  const me: Me = { id: "m1", name: "Ada Example", email: "ada@example.com", access, password: true, secondStep: true };
  let people: Me[] = [
    me,
    { id: "m2", name: "Bo Example", email: "bo@example.com", access: "admin", password: true, secondStep: false },
    { id: "m3", name: "Cy Example", email: "cy@example.com", access: "waiting", password: true, secondStep: true },
  ];
  let invites = [{ id: "i1", email: "di@example.com", expiresAt: "2026-02-01T10:00:00.000Z" }];
  let arrivals: Arrival[] = [{ id: "a1", domain: "wiki.example.com", product: "DraftMesh", target: "digitalocean", address: "203.0.113.50", at: "2026-01-15T10:00:00.000Z" }];
  let keyCopied = false;
  let aiTools: AiTools = {
    on: true, address: "https://deploy.example.com/mcp", networks: [], apps: [
      { id: "g1", name: "Claude", host: "claude.ai", person: "ada@example.com", access: "look", connectedAt: "2026-01-10T10:00:00.000Z", lastUsedAt: "2026-01-15T10:00:00.000Z", endsAt: "2026-02-09T10:00:00.000Z" },
      { id: "g2", name: "Example Editor", host: "localhost", person: "bo@example.com", access: "change", connectedAt: "2026-01-12T10:00:00.000Z", lastUsedAt: null, endsAt: "2026-02-11T10:00:00.000Z" },
    ],
  };
  let autoUpdates: AutoUpdates = { address: "https://deploy.example.com/ci/deploy", networks: [], key: null, alone: false, waiting: false, last: null };
  const note = (method: string, ...args: unknown[]): void => void calls.push({ method, args });
  return {
    me, calls,
    signOut: () => note("signOut"),
    reload: () => note("reload"),
    admin: {
      me: async () => me,
      people: async () => ({ people, invites }),
      async invite(email) {
        note("invite", email);
        if (!email.includes("@")) return fail("Nobody was invited.", "Correct the address.", { email: "That email address is not valid." });
        invites = [...invites, { id: `i${invites.length + 1}`, email, expiresAt: "2026-02-01T10:00:00.000Z" }];
        return { ok: true, value: { link: "https://deploy.example.com/auth/invite?token=example" } };
      },
      async cancelInvite(id) {
        note("cancelInvite", id);
        invites = invites.filter((i) => i.id !== id);
        return done;
      },
      async setAccess(id, grant) {
        note("setAccess", id, grant);
        people = people.map((p) => (p.id === id ? { ...p, access: grant } : p));
        return done;
      },
      async resetSignIn(id) {
        note("resetSignIn", id);
        return { ok: true, value: { link: "https://deploy.example.com/auth/reset?token=example" } };
      },
      arrivals: async () => ({ ok: true, value: arrivals }),
      async makeMoveCode() {
        note("makeMoveCode");
        return { ok: true, value: { code: "move1.example", until: "2026-01-15T10:15:00.000Z" } };
      },
      async acceptMove(id) {
        note("acceptMove", id);
        arrivals = arrivals.filter((a) => a.id !== id);
        return { ok: true, value: { deployment: "d1" } };
      },
      async refuseMove(id) {
        note("refuseMove", id);
        arrivals = arrivals.filter((a) => a.id !== id);
        return done;
      },
      updates: async () => ({ ok: true, value: updates }),
      async checkUpdates() {
        note("checkUpdates");
        return done;
      },
      async updateDeployer(commit) {
        note("updateDeployer", commit);
        if (updates) updates = { ...updates, state: "building" };
        return done;
      },
      security: async () => ({
        ok: true, value: { signIn: "builtin", networks: [], address: "203.0.113.7", proxyUnknown: false, keyApart: false, keyCopied, sessionHours: 12, idleMinutes: 60 },
      }),
      async copyKey() {
        note("copyKey");
        return { ok: true, value: { key: "example-key" } };
      },
      async confirmKey(key) {
        note("confirmKey", key);
        if (key !== "example-key") return fail("This is not the key of this server.", "Copy it again.", { key: "This is not the key." });
        keyCopied = true;
        return done;
      },
      aiTools: async () => ({ ok: true, value: aiTools }),
      async setAiTools(state) {
        note("setAiTools", state);
        aiTools = { ...aiTools, on: state === "on", apps: [] };
        return done;
      },
      async disconnectApp(id) {
        note("disconnectApp", id);
        aiTools = { ...aiTools, apps: aiTools.apps.filter((app) => app.id !== id) };
        return done;
      },
      autoUpdates: async () => ({ ok: true, value: autoUpdates }),
      async makeCiKey(id) {
        note("makeCiKey", id);
        autoUpdates = { ...autoUpdates, alone: true, key: { madeAt: "2026-01-15T10:00:00.000Z", madeBy: "ada@example.com", lastUsedAt: null, environment: "staging" } };
        return { ok: true, value: { key: "ci_example" } };
      },
      async removeCiKey(id) {
        note("removeCiKey", id);
        autoUpdates = { ...autoUpdates, alone: false, key: null };
        return done;
      },
      activity: async () => [
        { at: "2026-01-15T10:30:00.000Z", who: "bo@example.com", app: "Example Editor", action: "plan", about: "docs.example.com", ok: true },
        { at: "2026-01-15T10:25:00.000Z", who: "bo@example.com", action: "enterCode", about: null, ok: false, from: "198.51.100.4" },
        { at: "2026-01-15T10:20:00.000Z", who: "bo@example.com", action: "apply", about: "docs.example.com", ok: true },
        { at: "2026-01-15T10:05:00.000Z", who: "ada@example.com", action: "setAccess", about: "bo@example.com: admin", ok: true },
        { at: "2026-01-15T10:00:00.000Z", who: "bo@example.com", action: "connect", about: "docs.example.com", ok: false },
      ],
    },
  };
}
