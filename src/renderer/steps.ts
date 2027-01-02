// Which screen a deployment shows, and the small rules the forms share. No React here.
import { ANSWER_FIELD, answerField, DATABASE_PASSWORD, STORAGE_SECRET, type Question } from "../shared/contract";
import type {
  Choice, DeploymentSettings, DeploymentView, DnsZone, FieldErrors, LinkId, ProductInfo, SettingsInput, TargetId, TargetOptions,
} from "../shared/contract";

import { pickSize, suggest, type Suggestion } from "../shared/suggest";

export type ConfigStep = "where" | "connect" | "address" | "server" | "data" | "signin" | "review";
export type StepId = ConfigStep | "deploy" | "finish";

/** A setup step the user opened. `then`: where to go after it; undefined means the next step. */
export interface Visit {
  step: ConfigStep;
  then?: Visit | null;
}

export const STEP_LABELS: Record<StepId, string> = {
  where: "Where",
  connect: "Connect",
  address: "Address",
  server: "Server",
  data: "Data",
  signin: "Sign-in",
  review: "Review",
  deploy: "Deploy",
  finish: "Finish",
};

export const TARGETS: Record<TargetId, { name: string; line: string; suits: string; account: string }> = {
  digitalocean: {
    name: "DigitalOcean",
    line: "Rents you one small server at a fixed monthly price.",
    suits: "Best if you have no cloud account yet.",
    account: "DigitalOcean account",
  },
  aws: {
    name: "Amazon Web Services",
    line: "Runs one server in your AWS account. There is more to set up first.",
    suits: "Best if your organization already uses AWS.",
    account: "AWS account",
  },
  azure: {
    name: "Microsoft Azure",
    line: "Runs one server in your Azure subscription. There is more to set up first.",
    suits: "Best if your organization already uses Azure or Microsoft 365.",
    account: "Azure subscription",
  },
  gcp: {
    name: "Google Cloud",
    line: "Runs one server in your Google Cloud project. There is more to set up first.",
    suits: "Best if your organization already uses Google Cloud.",
    account: "Google Cloud project",
  },
  server: {
    name: "A Linux server you have",
    line: "Uses a machine you already run. Nothing new to pay for.",
    suits: "Best if you have a server the internet can reach.",
    account: "server",
  },
};

export const DATABASE_PRICING: Partial<Record<TargetId, LinkId>> = {
  digitalocean: "do-database-pricing", aws: "aws-database-pricing", azure: "azure-database-pricing", gcp: "gcp-database-pricing",
};

/** What the texts call the thing a deployment runs, and what it keeps. */
export interface What {
  name: string;
  /** At the start of a sentence. */
  Name: string;
  holds: string;
  kept: string;
}
export const nameWhat = ({ name, data }: ProductInfo): What =>
  ({ name, Name: name.charAt(0).toUpperCase() + name.slice(1), holds: `${data}, accounts and address`, kept: data });
export const whatOf = ({ about }: Pick<DeploymentView, "about">): What => nameWhat(about);

/** Something is asked on the sign-in step besides how people sign in. */
export const hasSignInChoice = ({ signIn }: ProductInfo): boolean => [signIn.builtin, signIn.oidc !== null, signIn.workos].filter(Boolean).length > 1;
export const isAnswered = (view: DeploymentView, { id, type }: Question): boolean =>
  (type === "password" ? view.answered.includes(id) : Boolean(view.settings.answers[id]));

/** Which parts of the product decide the steps. */
type Steps = Pick<ProductInfo, "database" | "storage">;

export function stepsFor(target: TargetId | null, about: Steps | null): StepId[] {
  const all: StepId[] = ["where", "connect", "address", "server", "data", "signin", "review", "deploy", "finish"];
  return all.filter((s) => (s === "server" ? target !== "server" : s === "data" ? Boolean(about?.database || about?.storage) : true));
}

/** The setup step after or before `step`. */
export function neighbour({ target, about }: Pick<DeploymentView, "target" | "about">, step: ConfigStep, by: 1 | -1): ConfigStep | null {
  const steps = stepsFor(target, about).filter((s): s is ConfigStep => s !== "deploy" && s !== "finish");
  return steps[steps.indexOf(step) + by] ?? null;
}

/** Where a draft picks up again. */
export function firstIncomplete(view: DeploymentView): ConfigStep {
  if (view.credentials === "missing") return "connect";
  if (view.settings.domain === "") return "address";
  if (view.target !== "server" && (view.settings.region === "" || view.settings.size === "")) return "server";
  if (view.about.email?.required && !view.settings.email) return "signin";
  return "review";
}

export type Screen = ConfigStep | "deploy" | "finish" | "failed" | "manage" | "off" | "removing" | "moved";

/** Only its address records are left: nothing can be set up again, only tidied up. */
export const isDeleted = (view: DeploymentView): boolean => !view.hasResources && view.dnsLeft.length > 0;

/** The snapshot decides; a visit only counts while the app is not changing anything. */
export function screenFor(view: DeploymentView, visit: Visit | null): Screen {
  switch (view.stage) {
    case "planning": return "review";
    // The plan stays valid until a setting is saved, so looking at a step does not drop it.
    case "review": return visit?.step ?? "review";
    case "applying": return "deploy";
    case "finishing": return visit?.step ?? "finish";
    case "removing": return "removing";
    case "draft": return visit?.step ?? firstIncomplete(view);
    case "failed":
      if (isDeleted(view)) return "failed";
      // After a delete that stopped, only deleting goes on: no step may lead to a new plan.
      return view.removalFailed && visit?.step !== "connect" ? "failed" : visit?.step ?? "failed";
    case "ready": return visit?.step ?? "manage";
    // Where turning it on makes a new server, the settings for that one can change first.
    case "off": return visit && (view.rebuilds || visit.step === "connect") ? visit.step : "off";
    case "moved": return "moved";
  }
}

/** Work the app is doing right now. The rail leads back to it from every page. */
export const isUnderWay = ({ stage }: DeploymentView): boolean => stage === "applying" || stage === "finishing" || stage === "removing";

/** What the rail says about a deployment that is under way, or was when its status page was last open. null: nothing. */
export function workOf(view: DeploymentView): { text: string; state: "active" | "done" | "failed" } | null {
  switch (view.stage) {
    case "applying":
      if (view.turning) return { text: view.turning === "backup" ? "Backup in progress" : view.turning === "off" ? "Turning off" : "Turning on", state: "active" };
      return { text: "Deployment in progress", state: "active" };
    case "finishing": return { text: "Deployment in progress", state: "active" };
    case "removing": return { text: "Deletion in progress", state: "active" };
    // A delete that could not start leaves a running server, and a problem to read.
    case "ready": return view.problem ? { text: "Deployment needs attention", state: "failed" } : { text: "Deployment finished", state: "done" };
    case "off": return view.problem || view.off === "partly" ? { text: "Deployment needs attention", state: "failed" } : { text: "Deployment turned off", state: "done" };
    case "failed": return { text: view.removalFailed ? "Deletion needs attention" : "Deployment needs attention", state: "failed" };
    default: return null;
  }
}

/** The address that is deployed. `settings` can already hold one that is not. */
export const liveDomain = (view: DeploymentView): string => view.url.replace(/^https:\/\//, "") || view.settings.domain;

/**
 * What a deployment that is off still costs a month, in dollars, where the provider's prices are the same everywhere: DigitalOcean takes
 * $0.10 for a GB of a volume, and $5 for a reserved address that no server uses (docs.digitalocean.com, January 2027).
 */
export function offMonthlyUsd({ target, settings: { diskGb, database } }: DeploymentView): number | null {
  if (target !== "digitalocean" || database?.kind === "managed") return null;
  return 5 + (diskGb + (database?.kind === "machine" ? database.diskGb : 0)) / 10;
}

/** The firewall may keep everyone but Cloudflare out. */
export const isClosed = ({ webLimit }: DeploymentView): boolean => webLimit !== null && ["on", "unsure", "outdated", "bypassed", "opening"].includes(webLimit);

/** The numbered step the rail marks for a screen. */
export function railStep(view: DeploymentView, screen: Screen): StepId | null {
  switch (screen) {
    case "failed": return view.removalFailed || isDeleted(view) ? null : view.finishing ? "finish" : view.hasResources ? "deploy" : "review";
    case "manage":
    case "off":
    case "moved":
    case "removing": return null;
    default: return screen;
  }
}

// --- Settings --------------------------------------------------------------

const FIELD_STEP: Record<string, ConfigStep> = {
  domain: "address", dnsZone: "address", dnsHost: "address",
  region: "server", zone: "server", size: "server", diskGb: "server", name: "server", project: "server",
  signIn: "signin", issuer: "signin", clientId: "signin", oidcName: "signin", organizationId: "signin", authkitDomain: "signin", clientSecret: "signin", image: "signin",
  allowedNetworks: "signin", email: "signin", emailRegion: "signin", emailEndpoint: "signin", emailHost: "signin", emailPort: "signin", emailUsername: "signin", emailFrom: "signin",
  database: "data", databaseHost: "data", databasePort: "data", databaseName: "data", databaseUsername: "data", databaseSize: "data", [answerField(DATABASE_PASSWORD)]: "data",
  storage: "data", storageEndpoint: "data", storageRegion: "data", storageBucket: "data", storageAccessKeyId: "data", [answerField(STORAGE_SECRET)]: "data",
};

export interface SortedErrors {
  /** The earliest step that owns an error. */
  step: ConfigStep | null;
  /** Messages for fields no screen shows. */
  unknown: string[];
}

export function sortErrors({ target, about }: Pick<DeploymentView, "target" | "about">, fields: FieldErrors): SortedErrors {
  const shown = stepsFor(target, about);
  const steps: ConfigStep[] = [];
  const unknown: string[] = [];
  for (const [field, message] of Object.entries(fields)) {
    const step = FIELD_STEP[field] ?? (field.startsWith(ANSWER_FIELD) ? "signin" : undefined);
    if (step && shown.includes(step)) steps.push(step);
    else unknown.push(message);
  }
  steps.sort((a, b) => shown.indexOf(a) - shown.indexOf(b));
  return { step: steps[0] ?? null, unknown };
}

export function isBefore({ target, about }: Pick<DeploymentView, "target" | "about">, a: ConfigStep, b: ConfigStep): boolean {
  const steps = stepsFor(target, about);
  return steps.indexOf(a) < steps.indexOf(b);
}

/** People paste whole addresses. */
export function cleanDomain(text: string): string {
  return text.trim().toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/[/?#].*$/, "").replace(/\.$/, "");
}

/** The hosted zone a domain belongs to: the longest match. Zone values can be opaque ids. */
export function matchZone(domain: string, zones: Choice[]): Choice | null {
  let best: Choice | null = null;
  const nameOf = (z: Choice) => z.label.toLowerCase().replace(/\.$/, "");
  for (const zone of zones) {
    const name = nameOf(zone);
    if (domain !== name && !domain.endsWith(`.${name}`)) continue;
    if (!best || name.length > nameOf(best).length) best = zone;
  }
  return best;
}

/** Where the record for `domain` can go. More than one when an account has several zones of the same name, as Route 53 allows. */
export function hostZones(domain: string, zones: DnsZone[]): DnsZone[] {
  const id = matchZone(domain, zones.map((z) => ({ value: z.id, label: z.name })))?.value;
  const name = zones.find((z) => z.id === id)?.name;
  return zones.filter((z) => z.name === name);
}

/** Cloudflare's own certificates are for a zone and the names directly in front of it. */
export const hasProxyCertificate = (domain: string, zone: DnsZone): boolean =>
  domain.split(".").length <= zone.name.split(".").length + 1;

/** Building the product on the server needs `memoryGb`. Providers round, so 4 GB can read a little lower. */
export function usableSizes(sizes: Choice[], image: DeploymentSettings["image"], memoryGb: number): Choice[] {
  if (image.kind === "custom") return sizes;
  return sizes.filter((s) => s.memoryMb === undefined || s.memoryMb >= memoryGb * 1000);
}

/** What the answers about the use lead to. null: not said, or the server exists, which has its own settings. */
export const suggestionFor = ({ usage, about, target, hasResources }: DeploymentView): Suggestion | null =>
  (usage && !hasResources ? suggest(usage, about, target) : null);

/** Saved settings, then this session's unsaved edits, with blanks filled from the provider's defaults. */
export function mergeSettings(
  view: DeploymentView, edits: Partial<SettingsInput>, options: TargetOptions | null,
): SettingsInput {
  const merged: SettingsInput = { ...view.settings, ...edits };
  if (!options || view.target === "server") return merged;
  const { defaults } = options;
  const pick = (value: string, choices: Choice[], fallback: string) => {
    if (value !== "" && (view.hasResources || choices.length === 0 || choices.some((c) => c.value === value))) return value;
    return choices.some((c) => c.value === fallback) ? fallback : choices[0]?.value ?? fallback;
  };
  // A draft can hold a project of an account that was connected before.
  const { project } = merged;
  if (project?.id && !view.hasResources && options.projects && !options.projects.problem && !options.projects.choices.some((c) => c.value === project.id)) merged.project = null;
  merged.region = pick(merged.region, options.regions, defaults.region);
  merged.zone = options.zones.length > 0 ? pick(merged.zone, options.zones, defaults.zone) : merged.zone;
  const suggested = suggestionFor(view);
  const sizes = usableSizes(options.sizes, merged.image, view.about.memoryGb);
  merged.size = sizes.some((s) => s.value === merged.size) || (view.hasResources && merged.size === view.settings.size && merged.size !== "")
    ? merged.size
    : suggested ? pickSize(sizes, suggested) ?? defaults.size : pick("", sizes, defaults.size);
  // Another region can have other sizes, and the step may not be seen again.
  const { database } = merged;
  if (database?.kind === "managed" && !view.hasResources && !options.databases.some((c) => c.value === database.size)) {
    const size = pickSize(options.databases, { memoryGb: suggested?.databaseMemoryGb ?? 0 });
    // One that was only suggested gives way where there is none.
    if (size !== undefined || database.size === "") merged.database = size === undefined ? null : { ...database, size };
  }
  if (database?.kind === "machine" && !sizes.some((c) => c.value === database.size) && !view.hasResources) {
    merged.database = { ...database, size: (suggested && pickSize(sizes, { memoryGb: suggested.databaseMemoryGb })) ?? pick("", sizes, defaults.size) };
  }
  return merged;
}

/** What is wrong with the numbers, before they go to the app: it takes nothing but real ones. */
export function numberErrors(target: TargetId, { diskGb, email, database }: SettingsInput): FieldErrors {
  return {
    ...(target === "server" || (Number.isInteger(diskGb) && diskGb >= 10 && diskGb <= 1000) ? {} : { diskGb: "Enter a whole number of GB from 10 to 1000." }),
    ...(email?.kind === "smtp" && !Number.isInteger(email.port) ? { emailPort: "Enter a port from 1 to 65535." } : {}),
    ...(database?.kind === "machine" && !(Number.isInteger(database.diskGb) && database.diskGb >= 10 && database.diskGb <= 1000) ? { databaseDisk: "Enter a whole number of GB from 10 to 1000." } : {}),
    ...(database?.kind === "own" && !Number.isInteger(database.port) ? { databasePort: "Enter a port from 1 to 65535." } : {}),
  };
}

/** The saved client secret belongs to another provider or client than the one in the form. */
export function secretIsStale(view: DeploymentView, { signIn }: Pick<SettingsInput, "signIn">): boolean {
  if (!view.hasClientSecret || signIn.kind === "builtin") return false;
  const saved = view.settings.signIn;
  if (saved.kind !== signIn.kind || saved.clientId !== signIn.clientId.trim()) return true;
  return saved.kind === "oidc" && signIn.kind === "oidc" && saved.issuer !== signIn.issuer.trim();
}

/** An empty secret keeps the saved one, unless that one belongs to another provider or client. */
export function withClientSecret(view: DeploymentView, input: SettingsInput): SettingsInput {
  return !input.clientSecret && secretIsStale(view, input) ? { ...input, clientSecret: "" } : input;
}

export function usd(amount: number): string {
  return `$${Number.isInteger(amount) ? amount : amount.toFixed(2)}`;
}

export function sizeText(size: Choice): string {
  return size.detail ? `${size.label}, ${size.detail}` : size.label;
}
