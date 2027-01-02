import { PassThrough, Readable } from "node:stream";
import { apiOf, createSource } from "../../src/engine/source";
import type { DeploymentView, DnsHost, DnsProviderId, FieldErrors, SettingsInput, TargetId } from "../../src/shared/contract";
import type {
  AddressRecord, Backup, BackupContents, Backups, Checks, Copier, DeploymentRecord, DeploymentSecrets, DeploymentStore, DnsProvider, Finisher, FinishUpdate, PlannedChange, ProxyLead, ServerOnboarding, TargetAdapter,
  Shelf, Source, Terraform, TerraformRun,
} from "../../src/shared/internal";
import type { MoveAnswer } from "../../src/move/seal";
import { createManager, type ManagerDeps } from "../../src/main/manager";
import { parseProduct } from "../../src/products";
import { DeployError } from "../../src/shared/internal";
import { DEPLOYER_REPOSITORY } from "../../src/shared/release";

export const COMMIT = "a".repeat(40);
export const NEWER = "b".repeat(40);
export const REPOSITORY = "https://github.com/GordoLabs/draftmesh_oss";
export const TRACKER_REPOSITORY = "https://github.com/example-org/tracker";
export const TRACKER_FILE = {
  format: 1, id: "tracker", name: "Example Tracker", summary: "Keeps a list of what is broken.", health: "/healthz",
  install: { compose: "deploy/server.yaml", prepare: "scripts/prepare.sh", service: "api", port: 8080, generate: ["DB_PASSWORD"] },
  questions: [
    { id: "email", env: "OWNER_EMAIL", label: "Your email address", type: "email" },
    { id: "password", env: "OWNER_PASSWORD", label: "Your password", type: "password", minLength: 12 },
  ],
};
export const TRACKER = parseProduct(TRACKER_FILE);
export const DOMAIN = "docs.example.com";
export const SETUP_URL = `https://${DOMAIN}/auth/setup?token=one-time-value`;
export const PRIVATE_KEY = "fake-private-key-for-tests";
export const TOKEN = "fake-provider-token";

export const DNS_TOKEN = "fake-dns-token";
export const ZONE: DnsHost = { provider: "cloudflare", zone: { id: "z1", name: "example.com" }, proxied: true };

export const change = (type: string, action: PlannedChange["action"] = "create"): PlannedChange => ({ address: `${type}.this`, type, action });
export const NEW_MACHINE = [change("digitalocean_volume"), change("digitalocean_droplet"), change("digitalocean_firewall")];

export const input = (over: Partial<SettingsInput> = {}): SettingsInput => ({
  domain: DOMAIN, name: "draftmesh", region: "nyc3", zone: "", size: "s-2vcpu-4gb", diskGb: 20, project: null, dnsZone: "", dnsHost: null, onlyCloudflare: false,
  signIn: { kind: "builtin" }, image: { kind: "release" }, allowedNetworks: [], answers: {}, email: null, database: null, storage: null, ...over,
});

export function record(over: Partial<DeploymentRecord> = {}): DeploymentRecord {
  return {
    version: 1, id: "one", product: "draftmesh", definition: null, target: "digitalocean", environment: null, usage: null, createdAt: "2026-01-02T03:04:05.000Z", settings: input(), accountLabel: "Acme", accountId: "id-acme",
    releaseCommit: COMMIT, repository: REPOSITORY, branch: "main", ownSource: false, privateRepository: false, hasResources: true, applied: true, everApplied: true, deployedDns: { domain: DOMAIN, dnsZone: "" }, attemptedDns: null,
    dnsRecords: [], dnsReplaces: null, dnsProxyAgreed: false, removing: false, off: null, restore: null, installFailed: false, installDue: null, ready: true, sshCidr: "203.0.113.7/32", webLimit: [], webSelf: "", webCheck: false, share: null, sharedData: null, move: null, takeover: null, bootKey: null, server: null, hostKey: "SHA256:old",
    outputs: { publicIp: "203.0.113.50", url: `https://${DOMAIN}` }, ...over,
  };
}

export const update = (over: Partial<FinishUpdate> = {}): FinishUpdate => ({
  publicIp: "203.0.113.50", dnsState: "resolved", dnsFound: [], installState: "done", installLines: [], siteState: "done",
  setupUrl: SETUP_URL, ...over,
});

/** A promise to hold a fake at, and let go later. */
export function gate(): { wait: Promise<void>; open(): void } {
  let open = (): void => undefined;
  return { wait: new Promise((done) => (open = done)), open: () => open() };
}

export const NEXT_KEY = "ssh-ed25519 BBBB test";

export function setup(records: DeploymentRecord[] = [], { releaseCommit = COMMIT, ...over }: Partial<ManagerDeps> & { releaseCommit?: string } = {}) {
  /** Everything with a side effect, in order. */
  const log: string[] = [];
  const saved = new Map(records.map((r) => [r.id, structuredClone(r)]));
  const secrets = new Map<string, DeploymentSecrets>(records.map((r) => [r.id, { credentials: { target: "digitalocean", token: TOKEN } }]));
  const views: DeploymentView[] = [];
  const removed: string[] = [];
  const opened: string[] = [];
  const runs: TerraformRun[] = [];
  const state = {
    key: "ssh-ed25519 AAAA test",
    /** The answers of the web Deployer, in order. An error is no answer. */
    answers: [] as (MoveAnswer | Error)[],
    account: { accountId: "id-acme", accountLabel: "Acme" },
    ip: "203.0.113.7",
    plan: NEW_MACHINE as PlannedChange[],
    outputs: { public_ip: "203.0.113.50" } as Record<string, string>,
    fields: {} as FieldErrors,
    prepared: [] as DeploymentRecord[],
    /** How the next copy off a server, and onto one, goes. `lost`: nobody knows how the server is. `fault`: what a look at the file finds. */
    backup: { problem: null, running: true, lost: null, fault: null, restoreProblem: null, placeProblem: null, wait: undefined } as {
      problem: DeployError | null; running: boolean; lost: Error | null; fault: Error | null; restoreProblem: Error | null; placeProblem: Error | null; wait: Promise<void> | undefined;
    },
    powerError: null as Error | null,
    /** The address records at the DNS provider, by name. */
    dns: {} as Record<string, AddressRecord[]>,
    dnsError: null as Error | null,
    limitable: true,
    taggable: true,
    shelved: false,
    tracker: TRACKER,
    ranges: ["104.16.0.0/13", "172.64.0.0/13"] as string[] | null,
    lead: "proxy" as ProxyLead,
    /** The newest commit of the source, and what a look at it finds. */
    source: { repository: REPOSITORY, branch: "main", commit: releaseCommit as string | null, token: undefined as string | undefined, lost: false, found: releaseCommit },
    /** What GitHub has for a deployment with a source of its own: the newest commit, by "repository branch", and the token it wants. */
    branches: {} as Record<string, string>,
    wants: undefined as string | undefined,
    /** The source's Dockerfile can build a Deployer. */
    hasDeployer: true as boolean | null,
    /** What staging runs has everything production has, and more. */
    ahead: true as boolean | null,
    checks: "passed" as Checks,
    /** The answers of opensThroughProxy, in order; then true. */
    opens: [] as boolean[],
    /** What WorkOS does not have yet, and what the key may not look up, by kind. */
    workos: { add: ["redirect", "signOut"], byHand: [] } as { add: string[]; byHand: string[] },
  };

  const store: DeploymentStore = {
    list: async () => [...saved.values()].map((r) => structuredClone(r)),
    get: async (id) => saved.get(id) ?? null,
    save: async (r) => {
      log.push(`save resources=${r.hasResources} applied=${r.applied} ready=${r.ready} ssh=${r.sshCidr || "closed"}`);
      saved.set(r.id, structuredClone(r));
    },
    remove: async (id) => void (log.push("remove folder"), saved.delete(id)),
    refreshTemplates: async () => void log.push("refresh templates"),
    settleTemplates: async () => undefined,
    canLimitWeb: async () => state.limitable,
    canTagProject: async () => state.taggable,
    folder: (id) => `/deployments/${id}`,
    secrets: async (id) => ({ ...secrets.get(id) }),
    secretsKind: async (id) => (secrets.get(id)?.credentials ? "session" : "missing"),
    setCredentials: async (id, credentials) => void secrets.set(id, { ...secrets.get(id), credentials }),
    setClientSecret: async (id, secret) => {
      log.push("set client secret");
      secrets.set(id, { ...secrets.get(id), oidcClientSecret: secret || undefined });
    },
    setAnswers: async (id, answers) => {
      const all = Object.entries({ ...secrets.get(id)?.answers, ...answers }).filter(([, answer]) => answer !== "");
      secrets.set(id, { ...secrets.get(id), answers: Object.fromEntries(all) });
    },
    setGitToken: async (id, token) => void secrets.set(id, { ...secrets.get(id), gitToken: token || undefined }),
    setGoogleKey: async (id, privateKey) => void secrets.set(id, { ...secrets.get(id), googleKey: privateKey || undefined }),
    setDnsCredentials: async (id, credentials) => {
      const now = secrets.get(id);
      secrets.set(id, { ...now, dns: { ...now?.dns, [credentials.provider]: credentials } });
    },
    remembersDns: async () => false,
    keyPair: async () => ({ privateKey: PRIVATE_KEY, publicKey: state.key, privateKeyPath: "/key" }),
    nextKey: async () => ({ privateKey: PRIVATE_KEY, publicKey: NEXT_KEY, privateKeyPath: "/next" }),
    useNextKey: async () => void (log.push("use next key"), state.key = NEXT_KEY),
    pack: async () => ({ templates: {}, state: "{}", privateKey: PRIVATE_KEY }),
    unpack: async (r) => void (log.push("unpack"), saved.set(r.id, structuredClone(r))),
    strip: async (id) => void (log.push("strip"), secrets.delete(id)),
  };
  const source: Source = {
    view: () => {
      const { repository, branch, commit, token, lost } = state.source;
      return { repository, branch, commit, token: lost ? "missing" : token ? "saved" : "none", isDefault: repository === REPOSITORY, checkedAt: null, problem: null };
    },
    latest: () => state.source,
    release: () => {
      const { repository, branch, commit, token, lost } = state.source;
      if (lost || !commit) throw new DeployError({ title: lost ? "No token." : "No commit.", hint: "Look again." });
      return { repository, branch, commit, ...(token ? { token } : {}) };
    },
    save: async ({ repository, branch, token }) => void Object.assign(state.source, { repository, branch, token, lost: false, commit: state.source.found }),
    check: async () => void (state.source.commit = state.source.found),
    hasDeployer: async () => state.hasDeployer,
    isAhead: async () => state.ahead,
    checks: async () => state.checks,
  };
  /** The Deployer's own, which is another repository with the same newest commit. */
  const deployerSource: Source = {
    ...source,
    view: () => ({ ...source.view(), repository: DEPLOYER_REPOSITORY }),
    latest: () => ({ ...state.source, repository: DEPLOYER_REPOSITORY }),
    release: () => ({ ...source.release(), repository: DEPLOYER_REPOSITORY }),
  };
  /** One added product, whose repository is like DraftMesh's with a settings file in it. */
  const trackerSource: Source = {
    ...source,
    view: () => ({ ...source.view(), repository: TRACKER_REPOSITORY, isDefault: false }),
    latest: () => ({ ...state.source, repository: TRACKER_REPOSITORY, definition: state.tracker }),
    release: () => ({ ...source.release(), repository: TRACKER_REPOSITORY, definition: state.tracker }),
  };
  const github = (async (url: string, init: RequestInit) => {
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (state.wants && new Headers(init.headers).get("authorization") !== `Bearer ${state.wants}`) return json({}, 404);
    if (url.includes("/compare/")) return state.ahead === null ? json({}, 404) : json({ status: state.ahead ? "ahead" : "diverged" });
    const sha = Object.entries(state.branches).find(([at]) => url === `${apiOf(at.split(" ")[0]!)}/git/ref/heads/${at.split(" ")[1]}`)?.[1];
    return sha ? json({ object: { sha } }) : json({}, 404);
  }) as unknown as typeof fetch;
  const box = { available: () => true, encrypt: (plain: string) => Buffer.from(plain), decrypt: (sealed: Buffer) => sealed.toString() };
  const openSource: ManagerDeps["openSource"] = ({ needsToken, name, ...start }) => createSource({
    path: null, box, fetchFn: github, now: () => new Date("2026-01-02T03:04:05.000Z"), standard: null, defaults: { ...start, needsToken }, name, settings: "the page of the server",
  });
  const shelf: Shelf = {
    products: () => (state.shelved ? [state.tracker] : []),
    source: (product) => (state.shelved && product === TRACKER.id ? trackerSource : null),
    add: async () => (state.shelved = true, state.tracker),
    remove: () => void (state.shelved = false),
  };
  /** Every provider shows the same records. */
  const guarded = <T>(value: () => T): Promise<T> => (state.dnsError ? Promise.reject(state.dnsError) : Promise.resolve(value()));
  const provider: DnsProvider = {
    zones: () => guarded(() => [ZONE.zone]),
    find: (_call, _zone, domain) => guarded(() => structuredClone(state.dns[domain] ?? [])),
    create: (_call, _zone, domain, ip, proxied) => guarded(() => {
      log.push(`dns create ${domain} ${ip}`);
      state.dns[domain] = [{ id: "r1", type: "A", value: ip, ...(proxied ? { proxied } : {}) }];
    }),
    update: (_call, _zone, domain, r, ip, proxied) => guarded(() => {
      log.push(`dns update ${domain} ${r.value} -> ${ip}`);
      state.dns[domain] = [{ id: r.id, type: "A", value: ip, ...(proxied ? { proxied } : {}) }];
    }),
    remove: (_call, _zone, domain, r) => guarded(() => {
      log.push(`dns remove ${domain} ${r.value}`);
      delete state.dns[domain];
    }),
  };
  const providers: Record<DnsProviderId, DnsProvider> = {
    cloudflare: provider, godaddy: provider, route53: provider, digitalocean: provider, hetzner: provider, porkbun: provider,
  };
  const terraform: Terraform = {
    ensure: async (onProgress) => onProgress(1),
    plan: async (run) => (runs.push(run), log.push("plan"), state.plan),
    apply: async () => void log.push("apply"),
    discard: async () => void log.push("discard"),
    destroy: async (_run, _onEvent, beforeChange) => (await beforeChange(), void log.push("destroy")),
    destroyOnly: async (_run, addresses) => void log.push(`destroy only ${addresses.join(" ")}`),
    resources: async () => ({}),
    outputs: async () => state.outputs,
  };
  const act = (name: string) => async (): Promise<void> => {
    log.push(name);
    if (state.powerError) throw state.powerError;
  };
  const adapter = (id: TargetId): TargetAdapter => ({
    id,
    power: id === "server" ? null : {
      off: act("power off"), on: act("power on"), deletes: id === "digitalocean" ? ["droplet"] : [],
      ...(id === "aws" ? { keepOff: act("keep off"), beforeDelete: act("wake") } : {}),
    },
    ...(id === "azure" ? { stopToReplace: async (_ctx, addresses) => void log.push(`stop to replace ${addresses.join(" ")}`) } : {}),
    verify: async () => state.account,
    options: async () => ({
      regions: [], zones: [], dnsZones: [], defaults: { region: "", zone: "", size: "" }, projects: null, databases: [], dnsNotice: null, notices: [],
      sizes: [{ value: "s-2vcpu-4gb", label: "Basic", monthlyUsd: 24 }],
    }),
    validate: () => ({}),
    prepare: async ({ record: r }) => (state.prepared.push(r), { prepared: true }),
    vars: ({ record: r }, prepared) => ({ ssh: r.sshCidr, web: [...r.webLimit, r.webSelf].join(" ").trim(), commit: r.releaseCommit, domain: r.settings.domain, ...prepared }),
    env: () => ({ PROVIDER_TOKEN: TOKEN }),
    secretsOf: (c) => (c.target === "digitalocean" ? [c.token] : []),
    cleanup: async () => void log.push("cleanup"),
    ssh: (r) => (id === "server" ? r.server! : { host: r.outputs!.publicIp, port: 22, user: "root" }),
    resourceLabels: { digitalocean_droplet: "Server", digitalocean_volume: "Documents disk", digitalocean_firewall: "Firewall" },
    pricingUrl: "https://example.com/prices",
    bootLogCommand: id === "server" ? null : "read the log",
  });
  const finisher: Finisher = {
    follow: async ({ onUpdate, ssh, rerunInstall }) => {
      log.push(rerunInstall ? "follow, install again" : "follow");
      ssh.onHostKey?.("SHA256:new");
      onUpdate(update());
    },
    setupLink: async () => SETUP_URL,
    serverIpv4: async () => null,
    publicIpv4: async () => state.ip,
    proxyLead: async () => state.lead,
    opensThroughProxy: async () => (log.push("check proxy"), state.opens.shift() ?? true),
    settledBehindProxy: async () => void log.push("settled"),
  };
  const onboarding: ServerOnboarding = {
    connect: async ({ credentials: c }) => c.acceptedFingerprint
      ? { kind: "connected", accountLabel: `${c.user}@${c.host}`, hostKey: c.acceptedFingerprint }
      : { kind: "confirmHostKey", fingerprint: "SHA256:shown" },
    stopServer: async (_target, _product, _key, beforeChange) => (await beforeChange(), void log.push("stop server")),
    addKey: async (_target, key) => void log.push(`add ${key.publicKey}`),
    dropKey: async (_target, key) => void log.push(`drop ${key}`),
  };
  const backups: Backups & { kept: Map<string, Backup> } = {
    kept: new Map(),
    list: () => [...backups.kept.values()],
    get: (id) => backups.kept.get(id) ?? null,
    async add(fill, onBytes) {
      const chunks: Buffer[] = [];
      const out = new PassThrough();
      out.on("data", (chunk: Buffer) => { chunks.push(chunk); onBytes?.(5 * 1024 ** 2); });
      await fill(out);
      log.push("keep backup");
      if (state.backup.fault) throw state.backup.fault;
      const backup: Backup = { ...JSON.parse(Buffer.concat(chunks).toString()) as BackupContents, id: `backup-${backups.kept.size + 1}`, bytes: 5 * 1024 ** 2 };
      backups.kept.set(backup.id, backup);
      return backup;
    },
    open: (id) => Readable.from([Buffer.from(JSON.stringify(backups.kept.get(id)))]),
    remove: (id) => void backups.kept.delete(id),
  };
  const copier: Copier = {
    async backUp({ contents, keepStopped, out }) {
      log.push(`copy data${keepStopped ? " and stay stopped" : ""}`);
      await state.backup.wait;
      if (state.backup.lost) throw state.backup.lost;
      if (!state.backup.problem) out.end(JSON.stringify(contents));
      return { running: state.backup.problem ? state.backup.running : !keepStopped, problem: state.backup.problem };
    },
    async restore({ contents, move }) {
      log.push(`restore ${contents.domain}${move ? ` to database=${move.to.database?.kind ?? "here"} files=${move.to.storage?.kind ?? "here"}` : ""}`);
      if (state.backup.restoreProblem) throw state.backup.restoreProblem;
    },
    async tryPlaces({ database, storage }) {
      log.push(`try${database ? " database" : ""}${storage ? " files" : ""}`);
      if (state.backup.placeProblem) throw state.backup.placeProblem;
    },
  };
  const released: string[] = [];
  const deps: ManagerDeps = {
    store, source, deployerSource, shelf, openSource, terraform, finisher, onboarding, backups, copier,
    placeForBackup: async () => null, chooseBackup: async () => null,
    targets: { digitalocean: adapter("digitalocean"), aws: adapter("aws"), azure: adapter("azure"), gcp: adapter("gcp"), server: adapter("server") },
    dns: providers,
    workos: {
      check: async (key, addresses) => {
        log.push(`workos check ${key}`);
        return { add: addresses.filter((a) => state.workos.add.includes(a.kind)), byHand: addresses.filter((a) => state.workos.byHand.includes(a.kind)) };
      },
      add: async (_key, addresses) => void log.push(`workos add ${addresses.map((a) => a.uri).join(" ")}`),
    },
    detectDns: async () => null,
    validateSettings: () => state.fields,
    extraEnv: ({ settings: s }, secret): Record<string, string> => (s.signIn.kind === "oidc" ? { SECRET: secret ?? "none" } : {}),
    awsProfiles: async () => ["default"],
    askServer: async (_move, ask) => {
      log.push(`ask ${ask}`);
      const answer = state.answers.shift() ?? new DeployError({ title: "No answer.", hint: "Try again." });
      if (answer instanceof Error) throw answer;
      return answer;
    },
    picker: { pick: async () => ({ ref: "r", name: "key.json" }), read: async () => "{}", release: (ref) => void released.push(ref) },
    draftmesh: {
      view: () => ({ address: null, workspace: null, savedAt: null, signedInAs: null, waiting: false, problem: null }),
      connect: async () => undefined, finish: async () => ({ ok: false, title: "", message: "", address: null }), workspaces: async () => ({ canCreate: true, workspaces: [] }),
      save: async () => ({ workspace: "Our deployments", replaced: 0, kept: [] }), open: async () => undefined, disconnect: () => undefined, forget: () => undefined, close: () => undefined,
    },
    resolve4: async () => ["203.0.113.60"],
    cloudflareRanges: async () => state.ranges,
    edition: "app",
    version: "0.1.0",
    platform: "darwin",
    canRemember: () => true,
    openExternal: async (url) => void opened.push(url),
    copyText: () => undefined,
    revealFolder: async () => undefined,
    now: () => new Date("2026-01-02T03:04:05.000Z"),
    wait: async () => undefined,
    onChange: (view) => void views.push(view),
    onRemoved: (id) => void removed.push(id),
    ...over,
  };
  const manager = createManager(deps);
  const view = async (id = "one"): Promise<DeploymentView> => (await manager.list()).find((v) => v.id === id)!;
  return { manager, deps, backups, log, saved, secrets, views, removed, opened, released, runs, state, view };
}
