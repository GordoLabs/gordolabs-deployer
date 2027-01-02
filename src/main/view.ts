// What the renderer is shown, computed from what main knows.
import { isDeepStrictEqual } from "node:util";
import type { DeploymentSettings, DeploymentView, DnsProviderId, Finishing, PlanReview, ProgressStep, Stage, TargetId, TargetOptions, UserError, WebLimitState } from "../shared/contract";
import { DEPLOYER, infoOf, productOf, type Product } from "../products";
import type { DeploymentRecord, PlannedChange, Release, Source, TargetAdapter, TerraformRun } from "../shared/internal";
import type { Moving } from "../shared/moves";
import { OTHER_LABEL } from "./progress";

const MACHINES: ReadonlySet<string> = new Set(["aws_instance", "azurerm_linux_virtual_machine", "google_compute_instance", "digitalocean_droplet"]);
const FIREWALLS: ReadonlySet<string> = new Set(["aws_security_group", "azurerm_network_security_group", "google_compute_firewall", "digitalocean_firewall"]);

/** The product's own server. Changes to its data server don't stop the site for good or give it another key. */
export const isMachine = (c: PlannedChange): boolean => MACHINES.has(c.type) && !/\.data_server\b/.test(c.address);
/** What brings a new version or changed settings to a machine that stays. */
const isInstall = (c: PlannedChange): boolean => c.address === "terraform_data.install" && c.action !== "delete";
export const isNewMachine = (c: PlannedChange): boolean => isMachine(c) && (c.action === "create" || c.action === "replace");
/** The machine stays, and has to run another script than the one it was made with. */
export const isInPlace = (changes: PlannedChange[]): boolean => changes.some(isInstall) && !changes.some(isNewMachine);
/** As the user sees them: a new machine runs its script by itself, so that is not a change of its own. */
export const shownChanges = (changes: PlannedChange[]): PlannedChange[] =>
  isInPlace(changes) ? changes.map((c) => (isInstall(c) ? { ...c, action: "update" } : c)) : changes.filter((c) => !isInstall(c));
/** The machine of a cloud, as its configuration in terraform/ calls it. */
export const MACHINE_AT = {
  aws: "aws_instance.this", azure: "azurerm_linux_virtual_machine.this", gcp: "google_compute_instance.this", digitalocean: "digitalocean_droplet.this", server: undefined,
} as const satisfies Record<TargetId, string | undefined>;
export const isFirewallOnly = (c: PlannedChange): boolean => FIREWALLS.has(c.type) && c.action !== "replace";

/** What makes a new server of the product take the place of the old one. The disk with the data and the address stay, and are attached to it again. */
const ATTACHMENTS: ReadonlySet<string> = new Set(["aws_volume_attachment", "aws_eip_association", "azurerm_virtual_machine_data_disk_attachment", "digitalocean_reserved_ip_assignment"]);
/** An update may make this change without a person who looks at it: it installs the product again, and leaves all the rest alone. */
export const isPlainUpdate = (c: PlannedChange): boolean => {
  if (/\.data_server\b/.test(c.address) || c.action === "delete") return false;
  if (isInstall(c)) return true;
  if (isMachine(c) || c.address === "terraform_data.deploy") return c.action !== "create";
  return ATTACHMENTS.has(c.type) || (FIREWALLS.has(c.type) && c.action === "update");
};

/** Edits to a deployment that has resources. They reach the record only when their plan is applied. */
export interface Pending {
  settings?: DeploymentSettings;
  /** As SettingsInput: "" clears it. */
  clientSecret?: string;
  /** Another release to install. */
  release?: Release;
  /** Comes with `release`: where updates come from then. null: from the source of the product. Left out when that stays as it is. */
  from?: Source | null;
  /** Comes with `release`: it may lack something that the server runs now, and the user knows. */
  older?: boolean;
  /** With these edits, the user has said what the client secret is (Entry.secretKnown). */
  secretKnown?: boolean;
  /** New passwords for the product's questions. "" clears one. */
  answers?: Record<string, string>;
}

/** A reviewed plan and what it was made from. */
export interface Planned {
  run: TerraformRun;
  changes: PlannedChange[];
  settings: DeploymentSettings;
  release: Release;
  sshCidr: string;
  webLimit: string[];
  webSelf: string;
  bootKey: string | null;
  sharedData: DeploymentRecord["sharedData"];
  dns: PlanReview["dns"];
  workos: PlanReview["workos"];
  /** What has to be copied before the plan is carried out. */
  moves: Moving | null;
  /** Remote access is only on for this update, and goes off after it. */
  closes: boolean;
  /** Nobody asked for it here: it was made because the checks of a new version passed. A newer version may take its place. */
  automatic?: boolean;
}

/** One deployment while the app runs. Holds secrets (setupUrl, pending, planned.run): only toView leaves main. */
export interface Runtime {
  record: DeploymentRecord;
  pending: Pending | null;
  /** The source behind record.ownSource. */
  own: Source | null;
  planned: Planned | null;
  stage: Stage;
  progress: ProgressStep[];
  review: PlanReview | null;
  finishing: Finishing | null;
  error: UserError | null;
  problem: UserError | null;
  credentials: DeploymentView["credentials"];
  dnsConnected: DnsProviderId[];
  hasClientSecret: boolean;
  /** The ids of the questions with a saved password. */
  answered: string[];
  options: TargetOptions | null;
  setupUrl: string | null;
  /** The last delete, in this run of the app, failed in a way that allows giving the deployment up. */
  givenUp: boolean;
  /** The frozen configuration knows how to limit who reaches the site. */
  limitable: boolean;
  /** The same, for the project tag on AWS. */
  taggable: boolean;
  /** While it is being turned off or on, or backed up. */
  turning: DeploymentView["turning"];
  /** The Deployer server it goes to did not answer the last time. */
  moveSilent: boolean;
  /** What this run of the app knows about the limit beyond the record. */
  web: Extract<WebLimitState, "changing" | "stuck" | "outdated" | "bypassed"> | null;
}

export const isBehindProxy = ({ dnsHost }: DeploymentSettings): boolean => dnsHost?.provider === "cloudflare" && dnsHost.proxied;
export const isLimited = ({ webLimit }: DeploymentRecord): boolean => webLimit.length > 0;
/** The user wants only Cloudflare to reach the site, and the app can see to it. */
export const wantsLimit = ({ target }: DeploymentRecord, settings: DeploymentSettings): boolean =>
  target !== "server" && isBehindProxy(settings) && settings.onlyCloudflare;

function webLimitState({ record, limitable, web, credentials }: Runtime): WebLimitState | null {
  if (record.target === "server" || !record.hasResources) return null;
  if (web === "changing") return web;
  const wanted = wantsLimit(record, record.settings);
  if (isLimited(record)) return !wanted ? "opening" : record.webCheck ? "unsure" : web ?? "on";
  if (!isBehindProxy(record.settings)) return null;
  if (!limitable) return "unavailable";
  if (!wanted) return "off";
  return web === "stuck" ? web : credentials === "missing" ? "connect" : "waiting";
}

/** What the next deployment installs. Nothing runs a draft's yet, so it follows the source. */
export function nextProduct({ record, pending }: Pick<Runtime, "record" | "pending">, newest: ReturnType<Source["latest"]>): Product {
  return productOf({ product: record.product, definition: pending?.release?.definition ?? (record.hasResources ? null : newest.definition) ?? record.definition });
}

/** Saving a form without changing anything is not an edit. */
export function hasEdits({ record, pending, hasClientSecret }: Runtime): boolean {
  if (!pending) return false;
  return (pending.settings !== undefined && !isDeepStrictEqual(pending.settings, record.settings)) ||
    Object.keys(pending.answers ?? {}).length > 0 ||
    (pending.clientSecret !== undefined && (pending.clientSecret !== "" || hasClientSecret)) ||
    (pending.release !== undefined && (pending.from !== undefined || pending.release.commit !== record.releaseCommit));
}

/** The server is deleted, but not the address records the app made for it. */
export const hasDnsLeft = (record: DeploymentRecord): boolean => !record.hasResources && record.dnsRecords.length > 0;

/** Names a running site had before, whose records could not be deleted. While it is being set up, that may still come. */
export const oldRecords = ({ hasResources, ready, dnsRecords, settings }: DeploymentRecord): DeploymentRecord["dnsRecords"] =>
  hasResources && ready ? dnsRecords.filter((own) => own.domain !== settings.domain) : [];

/** Whether discardPlan() has something to drop, and something sound to go back to. */
export function canDiscard(rt: Runtime): boolean {
  const { applied, hasResources, removing } = rt.record;
  if (removing || hasDnsLeft(rt.record)) return false;
  if (rt.stage === "review") return true;
  if (rt.stage === "ready" || rt.stage === "finishing" || rt.stage === "off") return hasEdits(rt);
  // Planning clears `finishing`, so a failure that still has it is one of the finishing steps.
  return rt.stage === "failed" && (applied || !hasResources) && (rt.finishing === null || hasEdits(rt));
}

/** DigitalOcean's projects need nothing from the configuration; the tag on AWS is part of it. */
export const canSetProject = ({ record: { target }, taggable, pending }: Runtime): boolean =>
  target === "digitalocean" || (target === "aws" && (taggable || pending?.release !== undefined));

/**
 * On the user's own server it would save nothing. A Deployer that updated itself would come back from its disk as the older one that is
 * recorded here, and might not read its own data any more.
 */
export const canTurnOff = ({ target, product, applied, removing, move, restore }: DeploymentRecord): boolean =>
  target !== "server" && applied && !removing && move === null && restore === null && !(product === DEPLOYER.id && target === "digitalocean");

/** Not for a Deployer: its data holds the keys to everything it manages. Nor with DynamoDB, whose tables would be missing from the backup, and be deleted after it. */
export const canBackUp = ({ product, applied, ready, removing, move, off, restore, settings }: DeploymentRecord): boolean =>
  product !== DEPLOYER.id && settings.database?.kind !== "dynamodb" && applied && ready && !removing && move === null && off === null && restore === null;

/** Where the data is that can go to another place. Once a move has begun, it can still change its mind. */
export const movesFrom = (record: DeploymentRecord): Pick<DeploymentSettings, "database" | "storage"> | null =>
  (canBackUp(record) || (record.restore?.moving && record.hasResources && !record.removing) ? { database: record.settings.database, storage: record.settings.storage } : null);

/** It is off, and turning it on makes a new server. */
export const rebuilds = ({ off, target }: DeploymentRecord): boolean => off === "off" && target === "digitalocean";

/** Whether forget() may drop a deployment that has resources. */
export function canAbandon({ record, stage, givenUp }: Runtime): boolean {
  if (!record.hasResources || stage === "removing") return false;
  // The user's own server costs nothing here, and a delete the app was closed in has failed too.
  return givenUp || (record.target === "server" && record.removing);
}

/** `newest`: what a first deployment or an update would install. */
export function toView(rt: Runtime, newest: ReturnType<Source["latest"]>, data: Pick<DeploymentView, "dataServers" | "dataServer" | "sharesData" | "restoring">): DeploymentView {
  const { record, pending } = rt;
  const isDraft = !record.hasResources && newest.commit !== null;
  return structuredClone({
    id: record.id,
    environment: record.environment,
    usage: record.usage,
    product: record.product,
    about: infoOf(nextProduct(rt, newest)),
    target: record.target,
    stage: rt.stage,
    createdAt: record.createdAt,
    settings: pending?.settings ?? record.settings,
    hasClientSecret: pending?.clientSecret === undefined ? rt.hasClientSecret : pending.clientSecret !== "",
    answered: [...new Set([...rt.answered, ...Object.keys(pending?.answers ?? {})])].filter((id) => pending?.answers?.[id] !== ""),
    credentials: rt.credentials,
    accountLabel: record.accountLabel,
    dnsConnected: rt.dnsConnected,
    ownsDnsRecord: record.hasResources && record.dnsRecords.some((own) => own.written && own.domain === record.settings.domain),
    dnsLeft: (hasDnsLeft(record) ? record.dnsRecords : oldRecords(record)).map(({ provider, domain }) => ({ provider, domain })),
    hasResources: record.hasResources,
    off: record.off,
    turning: rt.turning,
    updating: record.installDue !== null,
    canTurnOff: canTurnOff(record) && data.sharesData.length === 0,
    canBackUp: canBackUp(record),
    rebuilds: rebuilds(record),
    move: record.move && { to: record.move.to, state: record.move.state, silent: rt.moveSilent },
    keyDue: record.takeover?.keyDue ?? false,
    url: record.settings.domain ? `https://${record.settings.domain}` : "",
    progress: rt.progress,
    review: rt.review,
    finishing: rt.finishing,
    error: rt.error,
    problem: rt.problem,
    removalFailed: rt.stage === "failed" && record.removing,
    canAbandon: canAbandon(rt),
    canDiscard: canDiscard(rt),
    diskFixed: record.target !== "server" && record.everApplied,
    dataFixed: record.everApplied && movesFrom(record) === null,
    dataMoves: record.everApplied ? movesFrom(record) : null,
    ...data,
    sshOpen: record.target !== "server" && record.hasResources && record.sshCidr !== "",
    webLimit: webLimitState(rt),
    canLimitWeb: record.target !== "server" && (rt.limitable || pending?.release !== undefined),
    canSetProject: canSetProject(rt),
    releaseCommit: isDraft ? newest.commit! : record.releaseCommit,
    repository: isDraft ? newest.repository : record.repository,
    branch: isDraft ? newest.branch : record.branch,
    ownSource: record.ownSource && rt.own ? { product: record.product, ...rt.own.view() } : null,
    upgradeAvailable: canUpgrade(record, newest.commit),
  });
}

/** The commit alone decides: it names the same files in whatever repository it is. */
export const canUpgrade = (record: DeploymentRecord, newest: string | null): boolean =>
  record.applied && record.settings.image.kind === "release" && newest !== null && record.releaseCommit !== newest;

export const labeller = (record: DeploymentRecord, adapter: TargetAdapter) => (type: string, address = ""): string =>
  address === "terraform_data.install" ? `${productOf(record).name} on the server`
    : record.target === "server" && type === "terraform_data" ? `Install ${productOf(record).name} on ${record.server?.host ?? "your server"}`
    : adapter.resourceLabels[type] ?? OTHER_LABEL;

export function toReview(planned: PlannedChange[], labelOf: (type: string, address: string) => string, monthlyUsd: number | null, pricingUrl: string | null, dns: PlanReview["dns"], workos: PlanReview["workos"], project: PlanReview["project"], source: PlanReview["source"], moves: PlanReview["moves"], newSize = false): PlanReview {
  const changes = shownChanges(planned);
  const count = (...actions: PlannedChange["action"][]) => {
    const totals = new Map<string, number>();
    for (const c of changes) {
      if (!actions.includes(c.action)) continue;
      const label = labelOf(c.type, c.address);
      totals.set(label, (totals.get(label) ?? 0) + 1);
    }
    return [...totals].map(([label, n]) => ({ label, count: n }));
  };
  return {
    create: count("create"),
    change: count("update", "replace"),
    remove: count("delete"),
    replacesMachine: changes.some((c) => isMachine(c) && c.action === "replace"),
    resizes: newSize && changes.some((c) => isMachine(c) && c.action === "update"),
    inPlace: isInPlace(planned) || planned.some((c) => c.address === "terraform_data.deploy" && c.action === "replace"),
    monthlyUsd,
    pricingUrl: monthlyUsd === null ? pricingUrl : null,
    dns,
    workos,
    project,
    source,
    moves,
  };
}
