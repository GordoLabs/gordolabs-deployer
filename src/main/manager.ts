// The behaviour behind every DeployerApi method, free of Electron so that it can be tested with fakes.
//
// Three rules hold it together:
// - One operation at a time per deployment (rt.busy, taken before the first await). Following a new
//   machine until its site answers is not an operation: DNS can take hours, so whatever needs the
//   server meanwhile stops the follow, and settle() starts it again.
// - A deployment with resources keeps its edits (settings, client secret, release) in rt.pending, and
//   the record keeps describing what the server runs. apply() writes them just before Terraform
//   starts. The templates in the folder are the server's own as well, except from the planning of an
//   upgrade until its apply: restTemplates() sees to that before anything else uses them.
// - What is saved is never more optimistic than the cloud: hasResources before an apply, SSH "open"
//   before opening and until after closing, not applied while anything is being changed, "removing"
//   from just before a delete changes anything until all of it is gone. A delete that fails earlier
//   leaves the deployment as it was. Likewise "partly" off before the first machine stops or starts.
//
// The data of a backup goes on a new server once that answers, so that the product has made its secrets and its databases. Then the
// installation runs again. A move of the data to another place works the same way, with a copy of its own made just before the apply (copyToMove). While data is copied off a server, the record says that the installation failed: whatever happens, the product starts again.
//
// The limit to Cloudflare's addresses comes last and goes first: the firewall closes only once the site
// has opened through the proxy (watchWeb), and opens in the apply, before syncDns() touches the record.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { isIPv4 } from "node:net";
import { homedir } from "node:os";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { isDeepStrictEqual } from "node:util";
import type {
  AppInfo, BackupView, ConnectOutcome, Credentials, DeploymentSettings, DeploymentView, DnsCredentials, DnsHost, DnsProviderId, DnsZone, Documentation, EmailSettings, Environment, FieldErrors, Finishing, LogLine, PlanReview, ProductId,
  Result, SavedKeys, SettingsInput, SourceInput, SourceView, TargetId, UserError,
} from "../shared/contract";
import { ANSWER_FIELD, answerField, DATABASE_PASSWORD, DNS_NAMES, EMAIL_PASSWORD, OLDER_FIELD, STORAGE_SECRET } from "../shared/contract";
import { CLOUDFLARE_IPV4 } from "../dns/cloudflare-ranges";
import { secretsOf as dnsSecretsOf } from "../dns/common";
import { isPublicIpv4 } from "../dns/public-ip";
import { nextStep, removeOwn, sameName } from "../dns/record";
import { DATA_SHARES, databaseAccount, databaseValues, storageAccount, storageValues } from "../shared/data-services";
import { databaseProblem, filesProblem, movingTo, type Moving } from "../shared/moves";
import { startingWith } from "../shared/suggest";
import { accountOf, needsPassword } from "../shared/email";
import { CATALOG, DEPLOYER, DRAFTMESH, infoOf, isBuiltIn, missingAnswers, ownSecrets, productOf, sentence, type Product } from "../products";
import { copyFor, misfits, outsideOf, startFrom, strays } from "../engine/backups";
import { InvalidSource } from "../engine/source";
import type { Draftmesh } from "../draftmesh";
import { isDocumented, writeHandbook } from "../handbook";
import type { AskServer } from "../move/client";
import { PARCEL_LIMIT, type Parcel } from "../move/parcel";
import { readCode, sealFor, talkKey, type MoveAnswer } from "../move/seal";
import {
  DeployError, NothingFoundError,
  type Backup, type BackupContents, type Backups, type Checks, type Copier, type DataShare, type DeploymentRecord, type DeploymentSecrets, type DeploymentStore, type DnsProvider, type Finisher, type FinishUpdate, type KeyPair, type ManagedDns, type PlannedChange, type Power, type PowerContext, type ServerOnboarding, type SharedData, type Site,
  type Release, type Shelf, type Source, type SourceStart, type SshTarget, type StoredCredentials, type TargetAdapter, type Terraform, type TerraformEvent, type TerraformRun, type WorkosSetup,
} from "../shared/internal";
import { wordingFor } from "../shared/wording";
import { workosAddresses } from "../signin/workos";
import { formsOf, newGoogleKey, publicGoogleKey } from "../targets/gcp-sign-in";
import type { Calls } from "./ipc";
import { LINKS } from "./links";
import type { Picker } from "./picker";
import { addLines, createResourceSteps, type ResourceSteps } from "./progress";
import { createRedactor } from "./redact";
import {
  canAbandon, canBackUp, canDiscard, canSetProject, canTurnOff, canUpgrade, hasDnsLeft, hasEdits, isBehindProxy, isFirewallOnly, isInPlace, isLimited, isMachine, isNewMachine, isPlainUpdate, labeller, movesFrom, nextProduct, oldRecords, rebuilds, shownChanges, toReview, toView, wantsLimit, MACHINE_AT,
  type Pending, type Runtime,
} from "./view";

/** How every PNG begins, as base64. */
const PNG = "iVBORw0KGgo";

export interface ManagerDeps {
  store: DeploymentStore;
  /** Where DraftMesh comes from. */
  source: Source;
  /** Where the Deployer comes from, to set it up as a server. */
  deployerSource: Source;
  shelf: Shelf;
  /** The source of one deployment. Kept nowhere: the record and the saved token bring it back. */
  openSource(start: SourceStart): Source;
  terraform: Terraform;
  targets: Record<TargetId, TargetAdapter>;
  dns: Record<DnsProviderId, DnsProvider>;
  workos: WorkosSetup;
  detectDns(domain: string): Promise<DnsProviderId | "other" | null>;
  onboarding: ServerOnboarding;
  finisher: Finisher;
  copier: Copier;
  backups: Backups;
  /** Where the user wants the copy of a backup, or which file they have one in. null: nowhere. On a server, the browser sees to both. */
  placeForBackup(name: string): Promise<string | null>;
  chooseBackup(): Promise<string | null>;
  validateSettings(target: TargetId, input: SettingsInput, product: Product): FieldErrors;
  /** The server's own settings, beside the ones Terraform sets. */
  extraEnv(record: DeploymentRecord, clientSecret: string | undefined, secretAnswers?: Record<string, string>): Record<string, string>;
  awsProfiles(): Promise<string[]>;
  /** Speaks to the Deployer server that a deployment moves to. */
  askServer: AskServer;
  /** Where the documentation is kept, when somebody wants that. */
  draftmesh: Draftmesh;
  picker: Picker;
  resolve4(host: string): Promise<string[]>;
  /** The IPv4 ranges Cloudflare connects from, as it publishes them now; null when they can't be had. */
  cloudflareRanges(): Promise<string[] | null>;
  edition: AppInfo["edition"];
  version: string;
  platform: AppInfo["platform"];
  canRemember(): boolean;
  openExternal(url: string): Promise<void>;
  copyText(text: string): void;
  revealFolder(path: string): Promise<void>;
  now(): Date;
  /** Rejects as soon as the signal is aborted. */
  wait(ms: number, signal: AbortSignal): Promise<void>;
  onChange(view: DeploymentView): void;
  onRemoved(id: string): void;
}

export interface Manager extends Calls {
  /** Something is being changed or removed right now: quitting would leave it half done. */
  critical(): boolean;
  /** Stops everything and waits for it. */
  shutdown(): Promise<void>;
  /** Throws DeployError when a deployment from another Deployer can't be taken over here. */
  checkArrival(parcel: Parcel): Promise<void>;
  /** Takes it over. Safe to repeat for the same move. */
  receive(parcel: Parcel, moveId: string): Promise<void>;
  /** A deployment came with this move. */
  received(moveId: string): Promise<boolean>;
  /** A backup as a file to download, on a server. null: there is none. */
  backupFile(id: string): { name: string; bytes: number; open(): Readable } | null;
  /** addBackup() with a file that is sent here. */
  takeBackup(file: Readable): Promise<Result<BackupView>>;
  /** Comes back from a sign-in to DraftMesh, on a server. */
  finishDraftmesh: Draftmesh["finish"];
  /** Looks for a newer version of this deployment, and whether its checks passed. "current": there is none. */
  lookForUpdate(id: string): Promise<Result<{ checks: Checks | "current"; commit: string | null }>>;
  /**
   * Brings the deployment to this version, whose checks passed, if it is still the newest. Deploys by itself only while the
   * deployment is labeled `alone`, and only what changes nothing but the product's own server. Otherwise the plan waits for a person.
   * "later": something else is going on. Answers once the plan is made, or right away when there is none to make.
   */
  updateAfterChecks(id: string, commit: string, alone: Environment | null): Promise<Result<{ state: "later" | "current" | "deploying" | "waits"; why: string | null }>>;
  /** Somebody may not use this Deployer any more. */
  revoked(person: string): void;
  /** Resolves when nothing runs for this deployment any more (for tests). */
  idle(id: string): Promise<void>;
}

interface Entry extends Runtime {
  /** An emitSoon() that is still to come. */
  soon: NodeJS.Timeout | null;
  /** The next look at how far a move is, or whether a database that is off still is. */
  poll: NodeJS.Timeout | null;
  busy: boolean;
  job: Promise<void> | null;
  abort: AbortController | null;
  follow: { abort: AbortController; done: Promise<void> } | null;
  /** Sees to the limit to Cloudflare while the deployment is at rest (watchWeb). */
  watch: { abort: AbortController; done: Promise<void> } | null;
  saving: Promise<void>;
  /** Remote access was off before the data moved, and goes off again after it. */
  closes: boolean;
  /** What a server that stays has to run (record.installDue), from the last apply. It holds secrets. Read again from the state after a restart. */
  script: string | null;
  /** The user has said, in this session, what the recorded client secret is (or that there is none). */
  secretKnown: boolean;
  secretAsked: boolean;
}

class InvalidSettings extends DeployError {
  constructor(user: UserError, readonly fields: FieldErrors) {
    super(user);
  }
}

/** Without a database or a storage that the product can't use. */
const supported = (settings: DeploymentSettings, product: Product): DeploymentSettings =>
  ({ ...settings, database: product.database ? settings.database : null, storage: product.storage ? settings.storage : null });

const refuse = (title: string, hint: string): DeployError => new DeployError({ title, hint });

const ALLOW = "Allow this computer";
const OPEN = "Open to everyone";
/** How long new log lines wait for each other, in milliseconds. */
const LOG_PAUSE = 250;
/** How long until the app looks again whether a limited site still goes through Cloudflare. */
const LOOK_AGAIN = 10 * 60_000;
/** How often the app asks whether a deployment that moves was accepted: often at first, then ever less. */
const ASK_FIRST = 10_000;
const ASK_AT_MOST = 5 * 60_000;
/** How often the app looks whether the provider has started a database again that is turned off. */
const LOOK_OFF_FIRST = 10_000;
const LOOK_OFF = 60 * 60_000;
const MB = 1024 ** 2;
const interrupted = ({ target }: DeploymentRecord): UserError => ({
  title: "The last change did not finish.",
  hint: `Some of it may already ${target === "server" ? "be on your server" : "exist in your account"}. Review and deploy again to complete it, or delete the deployment.`,
});
const removalInterrupted = ({ target }: DeploymentRecord): UserError => ({
  title: "The deployment was not completely deleted.",
  hint: target === "server"
    ? "Delete it again to finish. If the server no longer exists, remove the deployment from the list instead."
    : "What is left may still cost money. Delete it again to remove the rest.",
});

/** An address that leads to a server no longer yours can end up at somebody else's. */
const dnsLeftError = (left: ManagedDns[], running = false): UserError => ({
  title: running ? "The address record of the old name is still there." : "The server is deleted, but its address record is not.",
  hint: `${left.map((own) => `The A record for ${own.domain} at ${DNS_NAMES[own.provider]} still leads to ${own.ip}.`).join(" ")} Delete it there, or connect again and let the app try once more.`,
});

/** What a look at the name's address found. */
function dnsLine(domain: string, { dnsState, dnsFound, publicIp }: FinishUpdate): string {
  const found = dnsFound.join(", ");
  switch (dnsState) {
    case "waiting": return `Looked up ${domain}: no address yet.`;
    case "wrong": return `Looked up ${domain}: it leads to ${found}, not to ${publicIp}.`;
    case "proxied": return `Looked up ${domain}: it leads to Cloudflare's proxy${found ? ` (${found})` : ""}.`;
    case "resolved": return `${domain} leads to the server at ${publicIp}.`;
  }
}

/** null: nothing to tell. A failure is told with its reason. */
function siteLine(domain: string, { siteState }: FinishUpdate): string | null {
  switch (siteState) {
    case "active": return `Asking https://${domain} until it answers with a security certificate.`;
    case "done": return `https://${domain} answered.`;
    default: return null;
  }
}

type Account = { accountId: string; accountLabel: string };

/** Accounts are compared by id. A record from before ids were kept has only the label to go by. */
function isRecordedAccount({ accountId, accountLabel }: DeploymentRecord, account: Account): boolean {
  if (accountId !== null) return accountId === account.accountId;
  return accountLabel === account.accountLabel || /^Account (\d+)\b/.exec(accountLabel ?? "")?.[1] === account.accountId;
}

/** What the record keeps of the release a server is built from. The token goes with the other secrets. */
const pinned = ({ repository, branch, commit, token, definition }: Release, { record, pending }: Pick<Runtime, "record" | "pending">) => ({
  releaseCommit: commit, repository, branch, privateRepository: token !== undefined, definition: definition ?? record.definition,
  ownSource: pending?.from === undefined ? record.ownSource : pending.from !== null,
});

const sameHost = (a: DeploymentRecord["server"], b: { host: string }): boolean => a?.host.toLowerCase() === b.host.toLowerCase();

export function createManager(deps: ManagerDeps): Manager {
  const { store, shelf, terraform, finisher } = deps;
  const wording = wordingFor(deps.edition);
  const entries = new Map<string, Entry>();
  let closing = false;

  // --- State -----------------------------------------------------------------

  const adapterOf = (rt: Entry): TargetAdapter => deps.targets[rt.record.target];
  const findSource = (product: ProductId): Source | null =>
    (product === DEPLOYER.id ? deps.deployerSource : isBuiltIn(product) ? deps.source : shelf.source(product));
  /** Where a product comes from. One that was taken off the shelf has no deployments left that could ask. */
  const sourceOf = (product: ProductId): Source => {
    const found = findSource(product);
    if (!found) throw refuse("This product is no longer in the Deployer.", "Add its repository again, then try once more.");
    return found;
  };
  /** What an update of this deployment would install. Its source may be gone when somebody tidied up by hand: then there is just no update. */
  const newestOf = ({ record, own }: Pick<Entry, "record" | "own">): ReturnType<Source["latest"]> =>
    (record.ownSource ? own : findSource(record.product))?.latest() ?? { repository: record.repository, branch: record.branch, commit: null };
  const viewOf = (rt: Entry): DeploymentView => {
    const view = toView(rt, newestOf(rt), dataOf(rt));
    return view.ownSource ? { ...view, ownSource: readable(view.ownSource) } : view;
  };
  const readable = (view: SourceView): SourceView => ({ ...view, problem: view.problem && { title: wording(view.problem.title), hint: wording(view.problem.hint) } });
  /** Where the updates of this deployment come from. */
  async function sourceFor(rt: Entry): Promise<Source> {
    const { record } = rt;
    if (!record.ownSource) return sourceOf(record.product);
    if (!rt.own) {
      const { gitToken: token } = record.privateRepository ? await store.secrets(record.id) : {};
      rt.own = deps.openSource({
        repository: record.repository, branch: record.branch, commit: record.releaseCommit, needsToken: record.privateRepository, name: sourceName(record.product),
        ...(token ? { token } : {}), ...(record.definition ? { definition: record.definition } : {}),
      });
    }
    return rt.own;
  }
  /** As the texts call its source. */
  const sourceName = (product: ProductId): string => (product === DEPLOYER.id ? "Deployer" : isBuiltIn(product) ? DRAFTMESH.name : shelf.source(product)?.latest().definition?.name ?? product);
  const comingProduct = (rt: Entry): Product => nextProduct(rt, newestOf(rt));
  const isCloud = (rt: Entry): boolean => rt.record.target !== "server";
  const emit = (rt: Entry): void => {
    if (rt.soon) clearTimeout(rt.soon);
    rt.soon = null;
    if (entries.get(rt.record.id) === rt) deps.onChange(viewOf(rt));
  };

  /** For a new line in a log. An installation prints many at once, and each view carries all of them. */
  const emitSoon = (rt: Entry): void => {
    if (closing) return;
    rt.soon ??= setTimeout(() => emit(rt), LOG_PAUSE).unref();
  };

  /** Adds to the log of the step that is running, if there is one. Whoever calls it has removed the secrets. */
  function note(rt: Entry, text: string): void {
    const step = rt.progress.find((s) => s.state === "active");
    if (!step) return;
    addLines((step.log ??= []), wording(text), deps.now());
    emitSoon(rt);
  }
  /** Terraform's own messages, for the log of the running step. */
  const noting = (rt: Entry, { redact }: TerraformRun) => {
    const redactor = createRedactor(redact);
    return ({ message }: TerraformEvent): void => note(rt, redactor(message));
  };

  /** Saves one after another, so that a late host key cannot undo a newer change. */
  function save(rt: Entry, patch: Partial<DeploymentRecord>): Promise<void> {
    const saved = rt.saving.then(async () => {
      const next = { ...rt.record, ...patch };
      await store.save(next);
      rt.record = next;
    });
    rt.saving = saved.catch(() => undefined);
    return saved;
  }

  async function credentialsOf(rt: Entry): Promise<StoredCredentials | null> {
    // The app's own key is on the server and in the folder: nothing to ask for again.
    if (rt.record.target === "server") return rt.record.server ? { target: "server" } : null;
    return (await store.secrets(rt.record.id)).credentials ?? null;
  }

  async function needCredentials(rt: Entry): Promise<StoredCredentials> {
    const credentials = await credentialsOf(rt);
    if (!credentials) throw refuse("You are not connected.", "Go to the connect step and sign in again, then retry.");
    return credentials;
  }

  /** What the configuration in the deployment's folder can do. */
  async function readTemplates(rt: Entry): Promise<void> {
    rt.limitable = await store.canLimitWeb(rt.record.id);
    rt.taggable = await store.canTagProject(rt.record.id);
  }

  async function refreshSecretKinds(rt: Entry): Promise<void> {
    const { id, server, target } = rt.record;
    rt.credentials = target === "server" ? (server ? "remembered" : "missing") : await store.secretsKind(id);
    const { oidcClientSecret, answers, dns } = await store.secrets(id);
    rt.hasClientSecret = Boolean(oidcClientSecret);
    rt.answered = Object.keys(answers ?? {});
    rt.dnsConnected = Object.keys(dns ?? {}) as DnsProviderId[];
    if (rt.record.move?.state !== "done") await sourceFor(rt).catch(() => undefined);
    await readTemplates(rt);
  }

  /** Undoes the refresh of an upgrade that was not carried out, so that the folder holds what the server runs. */
  async function restTemplates(rt: Entry): Promise<void> {
    if (rt.record.hasResources) await store.settleTemplates(rt.record.id);
    await readTemplates(rt);
  }

  function entryFor(record: DeploymentRecord): Entry {
    return {
      record, pending: null, own: null, planned: null, stage: "draft", progress: [], review: null, finishing: null, error: null,
      problem: null, credentials: "missing", dnsConnected: [], hasClientSecret: false, answered: [], options: null, setupUrl: null, givenUp: false, turning: null, moveSilent: false, soon: null, poll: null, busy: false, job: null,
      limitable: false, taggable: false, web: null, abort: null, follow: null, watch: null, saving: Promise.resolve(), closes: false, script: null, secretKnown: false, secretAsked: false,
    };
  }

  /** Puts the stage at what the record says. */
  function settle(rt: Entry): void {
    const { hasResources, applied, ready, removing, off } = rt.record;
    rt.planned = null;
    rt.review = null;
    rt.progress = [];
    rt.error = null;
    if (rt.record.move) {
      rt.watch?.abort.abort();
      Object.assign(rt, { stage: "moved", watch: null, web: null });
      askLater(rt);
    } else if (hasDnsLeft(rt.record)) {
      rt.stage = "failed";
      rt.error = dnsLeftError(rt.record.dnsRecords);
    } else if (!hasResources) rt.stage = "draft";
    else if (removing || !applied) {
      rt.stage = "failed";
      rt.error = (removing ? removalInterrupted : interrupted)(rt.record);
    } else if (off) {
      rt.watch?.abort.abort();
      Object.assign(rt, { stage: "off", finishing: null, setupUrl: null, watch: null, web: null });
      keepOff(rt);
    } else if (ready) {
      rt.stage = "ready";
      if (rt.setupUrl) rt.finishing ??= finishingFor(rt, "done");
      watchWeb(rt);
    } else return startFollow(rt);
    emit(rt);
  }

  /** The record itself has nothing wrong with it, so a "failed" stage only reports the last attempt. */
  const isSound = ({ record }: Entry): boolean => !record.hasResources || (record.applied && (record.ready || record.off !== null) && !record.removing);

  function notRemoving({ record }: Entry): void {
    if (record.removing) throw refuse("This deployment is being deleted.", removalInterrupted(record).hint);
    if (hasDnsLeft(record)) throw refuse("This deployment is deleted.", dnsLeftError(record.dnsRecords).hint);
  }

  /** What is turned off is not there to be changed. Where turning it on makes a new server, the settings for that one can change. */
  function mayChange(rt: Entry, settings = false): void {
    notRemoving(rt);
    if (rt.record.off && !(settings && rebuilds(rt.record))) throw refuse("This deployment is turned off.", "Turn it on first, then try again.");
  }

  /** A second installation on one server would replace the first one, over the same documents. */
  function notTaken(rt: Entry, server: DeploymentRecord["server"]): void {
    if (!server) return;
    for (const { record, stage } of entries.values()) {
      if (record.id !== rt.record.id && (record.hasResources || stage === "applying") && sameHost(record.server, server)) {
        throw refuse(`${server.host} already runs another deployment from your list.`, "Open that deployment to change it, or use another server.");
      }
    }
  }

  /**
   * Asks the provider whose account this is, just before Terraform uses it: the name of an AWS
   * profile stays the same when it is pointed at another account.
   */
  async function verifyAccount(rt: Entry): Promise<void> {
    if (!isCloud(rt)) return;
    const { hasResources, accountId, accountLabel } = rt.record;
    const account = await adapterOf(rt).verify(await needCredentials(rt));
    if (!isRecordedAccount(rt.record, account) && (hasResources || accountId !== null)) {
      throw refuse(
        "This is a different account.",
        hasResources
          ? `The deployment lives in "${accountLabel}", but your sign-in details are now for "${account.accountLabel}". Connect with the original account.`
          : `You connected "${accountLabel}", but your sign-in details are now for "${account.accountLabel}". Go to the connect step and connect again.`,
      );
    }
    if (accountId === null) await save(rt, account);
  }

  // --- Errors ----------------------------------------------------------------

  /** Everything of a deployment that must not be shown. */
  async function secretsIn(rt: Entry): Promise<string[]> {
    const secrets: string[] = [];
    if (rt.setupUrl) secrets.push(rt.setupUrl);
    if (rt.pending?.clientSecret) secrets.push(rt.pending.clientSecret);
    secrets.push(...Object.values(rt.pending?.answers ?? {}).filter(Boolean));
    if (rt.pending?.release?.token) secrets.push(rt.pending.release.token);
    try {
      const { credentials, oidcClientSecret, answers, gitToken, googleKey, dns } = await store.secrets(rt.record.id);
      secrets.push(...Object.values(answers ?? {}));
      if (gitToken) secrets.push(gitToken);
      if (googleKey) secrets.push(...formsOf(googleKey));
      for (const details of Object.values(dns ?? {})) secrets.push(...dnsSecretsOf(details));
      if (oidcClientSecret) secrets.push(oidcClientSecret);
      // After a move there is none, and this would make one.
      if (rt.record.move?.state !== "done") secrets.push((await store.keyPair(rt.record.id)).privateKey);
      if (credentials) secrets.push(...adapterOf(rt).secretsOf(credentials));
    } catch {
      // Redact with what we have.
    }
    return secrets;
  }

  async function toUserError(rt: Entry | null, error: unknown, submitted: string[] = []): Promise<UserError> {
    const redactor = createRedactor([...submitted, ...(rt ? await secretsIn(rt) : [])]);
    const redact = (text: string): string => wording(redactor(text));
    if (!(error instanceof DeployError)) {
      return {
        title: "Something unexpected went wrong.",
        hint: "Try again. If it keeps happening, restart the app.",
        ...(error instanceof Error && error.message ? { detail: redactor(error.message).slice(0, 2000) } : {}),
      };
    }
    const { title, hint, detail } = error.user;
    return { title: redact(title), hint: redact(hint), ...(detail ? { detail: redactor(detail) } : {}) };
  }

  /** Explains a failure over SSH that the firewall causes: it is closed, or open to an address we no longer have. */
  async function withAddressHint(rt: Entry, error: unknown): Promise<unknown> {
    if (!isCloud(rt) || !(error instanceof DeployError)) return error;
    const { sshCidr } = rt.record;
    const reason = sshCidr === ""
      ? "Remote access to the server is turned off."
      : await finisher.publicIpv4().then(
        (ip) => (`${ip}/32` === sshCidr ? null : "Your internet address has changed since remote access was allowed."),
        () => null,
      );
    const hints = [
      ...(reason ? [`${reason} Choose "${ALLOW}", then try again.`] : []),
      ...(isLimited(rt.record) ? [`The server lets only Cloudflare in. If ${rt.record.settings.domain} no longer goes through Cloudflare, choose "${OPEN}".`] : []),
    ];
    return hints.length > 0 ? new DeployError({ ...error.user, hint: [error.user.hint, ...hints].join(" ") }) : error;
  }

  // --- Operations ------------------------------------------------------------

  /** `moving`: the operation is part of a move. No other may touch a deployment that has one. */
  function take(id: string, moving = false): Entry {
    const rt = entries.get(id);
    if (!rt) throw refuse("This deployment is no longer in the list.", "Go back to the list and choose another one.");
    if (closing) throw refuse("The app is closing.", "Open it again to continue.");
    if (rt.busy) throw refuse("This deployment is busy.", "Wait until the current step has finished, then try again.");
    if (rt.record.move && !moving) {
      const { to, state } = rt.record.move;
      throw state === "done" ? refuse("This deployment is managed by the web Deployer now.", `Open ${to} to change it.`)
        : refuse("This deployment is moving to the web Deployer.", `An owner can accept it at ${to}. To change it here, take it back first.`);
    }
    rt.busy = true;
    clearProblem(rt);
    return rt;
  }

  function clearProblem(rt: Entry): void {
    if (!rt.problem) return;
    rt.problem = null;
    emit(rt);
  }

  /** Keeps a failure in the view too: the user may have left the screen that asked. */
  function keepProblem<T>(rt: Entry | null, result: Result<T>): Result<T> {
    if (rt && !result.ok) {
      rt.problem = result.error;
      emit(rt);
    }
    return result;
  }

  const failed = async (rt: Entry | null, error: unknown, submitted?: string[]): Promise<Result<never>> => ({
    ok: false,
    error: await toUserError(rt, error, submitted),
    ...(error instanceof InvalidSettings || error instanceof InvalidSource ? { fields: error.fields } : {}),
  });

  async function handbook(): Promise<Result<Documentation>> {
    await loaded;
    if (![...entries.values()].some(({ record }) => isDocumented(record))) {
      return { ok: false, error: { title: "There is nothing to document yet.", hint: "Deploy something first, then come back." } };
    }
    const deployments = [...entries.values()].map(({ record, stage }) => ({ record, stage, folder: store.folder(record.id) }));
    return { ok: true, value: writeHandbook({ now: deps.now(), edition: deps.edition, version: deps.version, platform: deps.platform, home: deps.edition === "app" ? homedir() : "", deployments }) };
  }

  async function withDraftmesh<T>(work: () => Promise<T>): Promise<Result<T>> {
    try {
      return { ok: true, value: await work() };
    } catch (error) {
      return failed(null, error);
    }
  }

  /**
   * An operation the caller waits for. `submitted` collects secrets the store does not have yet;
   * `keep` shows a failure in the view as well.
   */
  async function run<T>(id: string, body: (rt: Entry, submitted: string[]) => Promise<T>, keep = false, moving = false): Promise<Result<T>> {
    let rt: Entry | null = null;
    const submitted: string[] = [];
    try {
      await loaded;
      rt = take(id, moving);
      const work = body(rt, submitted);
      rt.job = work.then(() => undefined, () => undefined);
      return { ok: true, value: await work };
    } catch (error) {
      const result = await failed(rt, error, submitted);
      return keep ? keepProblem(rt, result) : result;
    } finally {
      if (rt) {
        rt.busy = false;
        rt.job = null;
      }
    }
  }

  /** An operation that answers once `check` has passed; its outcome shows in the view. */
  async function start(id: string, check: (rt: Entry) => Promise<void>, job: (rt: Entry, signal: AbortSignal) => Promise<void>, submitted: string[] = []): Promise<Result<null>> {
    let rt: Entry | null = null;
    try {
      await loaded;
      rt = take(id);
      await check(rt);
      if (closing) throw refuse("The app is closing.", "Open it again to continue.");
    } catch (error) {
      const result = await failed(rt, error, submitted);
      if (rt) rt.busy = false;
      return result;
    }
    const entry = rt;
    const abort = new AbortController();
    entry.abort = abort;
    entry.job = job(entry, abort.signal)
      .catch(async (error: unknown) => {
        const user = await toUserError(entry, error);
        if (entry.stage === "planning") await restTemplates(entry).catch(() => undefined);
        entry.planned = null;
        entry.review = null;
        note(entry, user.title);
        entry.progress = entry.progress.map((s) => (s.state === "active" ? { ...s, state: "failed" } : s));
        entry.stage = "failed";
        entry.error = user;
      })
      .finally(() => {
        entry.busy = false;
        entry.abort = null;
        entry.job = null;
        emit(entry);
      });
    return { ok: true, value: null };
  }

  // --- Following a new machine -----------------------------------------------

  async function sshTarget(rt: Entry): Promise<SshTarget> {
    const { privateKey } = await store.keyPair(rt.record.id);
    return {
      ...adapterOf(rt).ssh(rt.record),
      auth: { privateKey },
      // Read at each connection: once the first one has pinned the key, the others must match it.
      get hostKey() {
        return rt.record.hostKey;
      },
      onHostKey(fingerprint) {
        if (rt.record.hostKey) return;
        rt.record = { ...rt.record, hostKey: fingerprint };
        save(rt, { hostKey: fingerprint }).catch(() => undefined);
      },
    };
  }

  const siteOrigin = (rt: Entry): string => `https://${rt.record.settings.domain}`;

  /** null also means "used": the finisher takes the link back once there is an owner. */
  function takeSetupUrl(rt: Entry, link: string | null): boolean {
    rt.setupUrl = link && URL.canParse(link) && new URL(link).origin === siteOrigin(rt) ? link : null;
    return rt.setupUrl !== null;
  }

  /** On a cloud the app knows the address for sure; the user's own server may be behind another one. */
  const siteOf = (rt: Entry): Site => ({
    product: productOf(rt.record),
    domain: rt.record.settings.domain, publicIp: rt.record.outputs?.publicIp ?? "", exactAddress: isCloud(rt),
  });

  const isAutomatic = ({ record: { settings } }: Entry): boolean => settings.dnsZone !== "" || settings.dnsHost !== null;

  function finishingFor(rt: Entry, state: "pending" | "done"): Finishing {
    return {
      publicIp: rt.record.outputs?.publicIp ?? "",
      dns: { automatic: isAutomatic(rt), host: rt.record.settings.dnsHost, problem: null, state: state === "done" ? "resolved" : "waiting", found: [], log: [] },
      install: { state, lines: [] },
      site: { state, log: [] },
      restore: rt.record.restore ? { state: "pending", log: [] } : null,
      setupLinkReady: rt.setupUrl !== null,
    };
  }

  /** `restored`: the data of a backup has just been put on the server, which the page goes on to show. */
  function startFollow(rt: Entry, restored: Finishing["restore"] = null): void {
    if (closing) return;
    const abort = new AbortController();
    rt.stage = "finishing";
    rt.error = null;
    rt.progress = [];
    // Part of the data may be there already, and the product does not run.
    const begun = rt.record.restore?.begun ?? false;
    rt.finishing = finishingFor(rt, begun ? "done" : "pending");
    rt.finishing.restore ??= restored;
    const follow = { abort, done: Promise.resolve() };
    rt.follow = follow;
    const current = (): boolean => rt.follow === follow;
    // The finisher reports states, so the logs say what each change of one means.
    const dnsLog = rt.finishing.dns.log;
    const siteLog = rt.finishing.site.log;
    const tell = (log: LogLine[], text: string): void => {
      if (log.at(-1)?.text !== text) addLines(log, wording(text), deps.now());
    };
    const { domain, dnsHost } = rt.record.settings;
    const noteInstall = (installFailed: boolean): void => {
      if (rt.record.installFailed === installFailed) return;
      rt.record = { ...rt.record, installFailed };
      save(rt, { installFailed }).catch(() => undefined);
    };
    follow.done = (async () => {
      try {
        if (begun) {
          if (await putBack(rt, current, abort.signal)) startFollow(rt, rt.finishing?.restore);
          return;
        }
        // First, or a resolver could look too early and remember that there is no such name.
        if (dnsHost) tell(dnsLog, `Checking the address record for ${domain} at ${DNS_NAMES[dnsHost.provider]}.`);
        const dnsProblem = await syncDns(rt, abort.signal);
        if (!current()) return;
        if (dnsHost) tell(dnsLog, dnsProblem?.title ?? "The address record is in place.");
        if (dnsProblem) {
          rt.finishing = { ...rt.finishing!, dns: { ...rt.finishing!.dns, problem: dnsProblem } };
          emit(rt);
        }
        const redact = createRedactor(await secretsIn(rt));
        const script = rt.record.installDue ? await scriptFor(rt) : undefined;
        const ssh = await sshTarget(rt);
        if (!current()) return;
        await finisher.follow({
          ...siteOf(rt),
          limited: isLimited(rt.record),
          ssh,
          bootLogCommand: adapterOf(rt).bootLogCommand,
          rerunInstall: rt.record.installFailed,
          ...(script === undefined ? {} : { script }),
          signal: abort.signal,
          onUpdate(u) {
            if (!current()) return;
            if (u.installState === "failed" || u.installState === "done") noteInstall(u.installState === "failed");
            tell(dnsLog, dnsLine(domain, u));
            const site = siteLine(domain, u);
            if (site) tell(siteLog, site);
            rt.finishing = {
              publicIp: u.publicIp,
              dns: { automatic: isAutomatic(rt), host: rt.record.settings.dnsHost, problem: dnsProblem, state: u.dnsState, found: u.dnsFound, log: dnsLog },
              install: { state: u.installState, lines: u.installLines.map((line) => wording(redact(line))) },
              site: { state: u.siteState, log: siteLog },
              restore: rt.finishing?.restore ?? null,
              // The owner comes with the data.
              setupLinkReady: rt.record.restore ? false : takeSetupUrl(rt, u.setupUrl),
            };
            emit(rt);
          },
        });
        if (!current()) return;
        if (rt.record.restore) {
          if (await putBack(rt, current, abort.signal)) startFollow(rt, rt.finishing?.restore);
          return;
        }
        rt.closes ||= rt.record.installDue?.closes ?? false;
        rt.script = null;
        await save(rt, { ready: true, installFailed: false, installDue: null });
        await readTemplates(rt);
        if (!current()) return;
        rt.stage = "ready";
      } catch (error) {
        const user = await toUserError(rt, await withAddressHint(rt, error));
        await rt.saving;
        if (!current()) return;
        if (rt.finishing?.site.state === "failed") tell(siteLog, user.title);
        if (rt.finishing?.restore?.state === "active") {
          tell(rt.finishing.restore.log, user.title);
          rt.finishing = { ...rt.finishing, restore: { ...rt.finishing.restore, state: "failed" } };
        }
        rt.stage = "failed";
        rt.error = user;
      }
      rt.follow = null;
      if (rt.stage === "ready") {
        const closes = rt.closes && !rt.busy;
        rt.closes = false;
        if (closes) void closeAgain(rt);
        else watchWeb(rt);
      }
      emit(rt);
    })();
    emit(rt);
  }

  /** What a server that stays has to run. */
  async function scriptFor(rt: Entry): Promise<string> {
    if (rt.script === null) {
      await ensureTools(() => undefined);
      const outputs = await terraform.outputs(await buildRun(rt, rt.record, await store.secrets(rt.record.id), false));
      rt.script = outputs.install_script ?? null;
    }
    if (rt.script === null) throw refuse("The new version could not be read from the app's records.", "Check the plan again and let the app replace the server.");
    return rt.script;
  }

  /** Puts the data of its backup on a server that is set up. The installation has to run again after that. false: the follow was stopped meanwhile. */
  async function putBack(rt: Entry, current: () => boolean, signal: AbortSignal): Promise<boolean> {
    const { backup: id } = rt.record.restore!;
    const backup = deps.backups.get(id);
    if (!backup) throw refuse("The backup is not here any more.", "Without it, this server stays empty. Delete this deployment, then add the backup file again and deploy it from there.");
    const { moving } = rt.record.restore!;
    const log: LogLine[] = [];
    const tell = (text: string): void => {
      addLines(log, wording(text), deps.now());
      rt.finishing = { ...rt.finishing!, restore: { state: "active", log } };
      emit(rt);
    };
    tell(`${moving ? "Sending the data" : `Sending the backup of ${backup.domain}`} to the server (${Math.max(1, Math.round(backup.bytes / MB))} MB).`);
    await save(rt, { restore: { ...rt.record.restore!, begun: true } });
    await deps.copier.restore({ ssh: await sshTarget(rt), product: productOf(rt.record), contents: backup, source: deps.backups.open(id), signal, ...(moving ? { move: { ...moving, to: rt.record.settings } } : {}) });
    // Its old database on the data server of another product is not used any more.
    if (moving) await leaveData(rt, rt.record.sharedData?.from);
    await save(rt, { restore: null, installFailed: true });
    if (!current()) return false;
    tell(`The data is on the server. Starting ${productOf(rt.record).name} with it.`);
    rt.finishing = { ...rt.finishing!, restore: { state: "done", log } };
    return true;
  }

  async function stopFollow(rt: Entry): Promise<void> {
    const { follow } = rt;
    rt.follow = null;
    follow?.abort.abort();
    await follow?.done;
  }

  // --- The limit to Cloudflare's addresses --------------------------------------

  const needsUpdate = (): DeployError => refuse("This server needs an update before it can be limited.", "Install the update first, then try again.");

  /** Plans and makes a change of the firewall, and of nothing else. */
  async function changeFirewall(
    rt: Entry, patch: Partial<Pick<DeploymentRecord, "sshCidr" | "webLimit" | "webSelf" | "webCheck">>, signal: AbortSignal, before: () => Promise<void> | void = () => undefined,
    allowed: (change: PlannedChange) => boolean = isFirewallOnly,
  ): Promise<void> {
    await restTemplates(rt);
    // Terraform would only warn, and the record would then claim a limit that is not there.
    if (patch.webLimit && patch.webLimit.length > 0 && !rt.limitable) throw needsUpdate();
    const tfRun = await buildRun(rt, { ...rt.record, ...patch }, await store.secrets(rt.record.id), false, signal);
    const changes = await terraform.plan(tfRun, noting(rt, tfRun));
    if (!changes.every(allowed)) {
      await terraform.discard(tfRun.folder);
      throw refuse(
        "This would change more than the firewall, so nothing was changed.",
        "The server has other changes waiting, such as an update. Review and deploy those first, then try again.",
      );
    }
    await before();
    if (changes.length > 0) await terraform.apply(tfRun, noting(rt, tfRun));
    else await terraform.discard(tfRun.folder);
  }

  /** What the user wants, in the settings the server runs with and in edits that wait. */
  async function wishLimit(rt: Entry, onlyCloudflare: boolean): Promise<void> {
    if (rt.pending?.settings) rt.pending = { ...rt.pending, settings: { ...rt.pending.settings, onlyCloudflare } };
    if (rt.record.settings.onlyCloudflare !== onlyCloudflare) await save(rt, { settings: { ...rt.record.settings, onlyCloudflare } });
  }

  const EVERYONE = { webLimit: [], webSelf: "", webCheck: false };

  /** Closes the firewall to everyone but Cloudflare, looks whether the site still opens, and opens it again if not. */
  async function limitWeb(rt: Entry, signal: AbortSignal): Promise<void> {
    const { settings: { domain }, webLimit: ranges, webSelf, webCheck } = rt.record;
    await needClientSecret(rt, rt.record.settings);
    await ensureTools(() => undefined);
    const webLimit = await deps.cloudflareRanges() ?? (ranges.length > 0 ? ranges : [...CLOUDFLARE_IPV4].sort());
    const limited = { webLimit, webSelf: "" };
    let started = false;
    try {
      // Saved first: whatever happens from here on, the next start of the app checks the site, and opens it if need be.
      await changeFirewall(rt, limited, signal, async () => {
        await save(rt, { ...limited, webCheck: true });
        started = true;
      });
    } catch (error) {
      // Half of a change could keep Cloudflare out as well.
      if (started && !signal.aborted) {
        const before = ranges.length > 0 ? { webLimit: ranges, webSelf, webCheck } : EVERYONE;
        await changeFirewall(rt, before, signal).then(() => save(rt, before)).catch(() => undefined);
      }
      throw error;
    }
    if (await finisher.opensThroughProxy(siteOf(rt), signal)) return save(rt, { webCheck: false });
    await changeFirewall(rt, EVERYONE, signal);
    await save(rt, EVERYONE);
    await wishLimit(rt, false);
    throw refuse(
      "The site did not open with only Cloudflare let in, so everyone can connect to the server again.",
      `Check that ${domain} goes through Cloudflare's proxy and opens in your browser, then turn the limit on again.`,
    );
  }

  /** The limit is on, and the site has opened with it. */
  const limitHolds = ({ record }: Entry): boolean => isLimited(record) && !record.webCheck;

  /** limitWeb() as an operation of its own. Never rejects. The caller has made sure that nothing else runs. */
  function startLimit(rt: Entry): Promise<void> {
    const abort = new AbortController();
    Object.assign(rt, { busy: true, abort, web: "changing", problem: null });
    emit(rt);
    rt.job = limitWeb(rt, abort.signal)
      .then(() => { rt.web = null; }, async (error: unknown) => {
        const problem = abort.signal.aborted ? null : await toUserError(rt, error);
        Object.assign(rt, { problem, web: isLimited(rt.record) ? null : "stuck" });
      })
      .finally(() => {
        Object.assign(rt, { busy: false, abort: null, job: null });
        if (limitHolds(rt)) watchWeb(rt);
        emit(rt);
      });
    return rt.job;
  }

  /** Brings the limit on, or checks it after a deployment. One that holds is only looked at, now and then; `update` renews its list. */
  function watchWeb(rt: Entry, update = false): void {
    rt.watch?.abort.abort();
    rt.watch = null;
    const wanted = !closing && wantsLimit(rt.record, rt.record.settings) && (isLimited(rt.record) || rt.limitable);
    // What the last look found stands until the next one.
    if (!wanted || !limitHolds(rt)) rt.web = null;
    if (!wanted) return;
    const { domain } = rt.record.settings;
    const abort = new AbortController();
    const { signal } = abort;
    const look = async (): Promise<void> => {
      const [lead, ranges] = await Promise.all([finisher.proxyLead(domain), deps.cloudflareRanges()]);
      if (signal.aborted) return;
      const { web } = rt;
      if (lead === "elsewhere") rt.web = "bypassed";
      else if (lead === "proxy" || web !== "bypassed") rt.web = ranges?.some((range) => !rt.record.webLimit.includes(range)) ? "outdated" : null;
      if (rt.web !== web) emit(rt);
      const timer = setTimeout(() => void look().catch(() => undefined), LOOK_AGAIN);
      timer.unref();
      signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    };
    const done = (async () => {
      if (limitHolds(rt) && !update) return look();
      if (!isLimited(rt.record)) await finisher.settledBehindProxy(siteOf(rt), signal);
      // A request of the user goes first. If it leaves the deployment at rest elsewhere, settle() starts another watch.
      while (rt.busy && !signal.aborted) await Promise.all([rt.job, new Promise((later) => setTimeout(later, 20))]);
      if (signal.aborted || rt.stage !== "ready" || rt.credentials === "missing") return;
      await startLimit(rt);
    })().catch(() => undefined);
    rt.watch = { abort, done };
  }

  // --- Address records at a DNS provider ---------------------------------------

  const dnsCredentials = async (rt: Entry, provider: DnsProviderId) => (await store.secrets(rt.record.id)).dns?.[provider] ?? null;

  /** The app has made this record, for the address the server has. */
  const isWritten = ({ record: { dnsRecords, outputs } }: Entry, host: DnsHost, domain: string): boolean =>
    dnsRecords.some((own) => own.written && sameName(own, host, domain) && own.ip === outputs?.publicIp && own.proxied === host.proxied);

  const notConnected = (provider: DnsProviderId): DeployError =>
    refuse(`The app is not connected to ${DNS_NAMES[provider]}.`, "Go to the address step in the settings and connect again.");

  /** What a deploy would do to the address record; null when nothing. */
  async function planDns(rt: Entry, { domain, dnsHost }: DeploymentSettings, signal: AbortSignal): Promise<PlanReview["dns"]> {
    if (!dnsHost) return null;
    const { outputs, server, dnsRecords } = rt.record;
    const { provider, proxied } = dnsHost;
    const write = { provider, domain, replaces: null, proxied, proxyOnly: false };
    try {
      const credentials = await dnsCredentials(rt, provider);
      if (!credentials) throw notConnected(provider);
      const ip = outputs?.publicIp ?? (isIPv4(server?.host ?? "") ? server!.host : null);
      const step = await nextStep(deps.dns[provider], { credentials, signal }, dnsHost, domain, ip, dnsRecords);
      if (step.kind === "update") return { ...write, replaces: step.replaces, proxyOnly: step.proxyOnly };
      // Terraform's own record is there now, and this plan deletes it.
      const { settings } = rt.record;
      return step.kind === "create" || (settings.dnsZone !== "" && settings.domain === domain) ? write : null;
    } catch (error) {
      signal.throwIfAborted();
      // The record is there already: expired details must not stand in the way of an update.
      if (isWritten(rt, dnsHost, domain)) return null;
      throw error;
    }
  }

  /**
   * Makes the name lead to the server, and deletes the records of names it had before. Safe to repeat.
   * Never fails the deployment: returns what went wrong, and the user can still add the record by hand.
   */
  async function syncDns(rt: Entry, signal: AbortSignal): Promise<UserError | null> {
    const { settings: { domain, dnsHost }, outputs } = rt.record;
    let problem: UserError | null = null;
    if (dnsHost) {
      try {
        await writeDns(rt, dnsHost, domain, outputs?.publicIp ?? "", signal);
      } catch (error) {
        signal.throwIfAborted();
        problem = await toUserError(rt, error);
      }
    }
    for (const own of rt.record.dnsRecords.filter((o) => o.domain !== domain)) {
      // Kept on a failure: the view shows it (oldRecords), and the user can try again.
      await removeDns(rt, own, false, signal).catch(() => signal.throwIfAborted());
    }
    return problem;
  }

  async function writeDns(rt: Entry, host: DnsHost, domain: string, ip: string, signal: AbortSignal): Promise<void> {
    const provider = deps.dns[host.provider];
    const credentials = await dnsCredentials(rt, host.provider);
    if (!credentials) {
      if (isWritten(rt, host, domain)) return;
      throw notConnected(host.provider);
    }
    if (!isPublicIpv4(ip)) {
      throw refuse("The app could not find your server's public address.", "Add the record yourself, with the address people reach the server at.");
    }
    const call = { credentials, signal };
    const step = await nextStep(provider, call, host, domain, ip, rt.record.dnsRecords);
    const mine: ManagedDns = { provider: host.provider, zone: host.zone, domain, ip, proxied: host.proxied, written: false };
    const isMine = (own: ManagedDns): boolean => sameName(own, host, domain) && own.ip === ip;
    if (step.kind === "update" && step.replaces !== null && step.replaces !== rt.record.dnsReplaces) {
      throw refuse(
        `${domain} already leads to ${step.replaces}.`,
        "That is not what the plan you agreed to said, so the app left the record alone. Choose to change the settings and check the plan again, or change the record yourself.",
      );
    }
    const before = rt.record.dnsRecords;
    /** The user agreed to one change, not to the same one again later. */
    const settled = { dnsReplaces: null, dnsProxyAgreed: false };
    if (step.kind === "update" && step.proxyOnly) {
      // The address is right. Somebody may have changed the proxy on purpose, as while the site gets its certificate.
      // The plan may not have known yet that the address it named was the server's own.
      const agreed = rt.record.dnsProxyAgreed || rt.record.dnsReplaces === step.record.value;
      if (agreed) await provider.update(call, host.zone, domain, step.record, ip, host.proxied);
      // Whether the record is the app's own stays as it was.
      const proxied = agreed ? host.proxied : !host.proxied;
      return save(rt, { dnsRecords: before.map((own) => (isMine(own) ? { ...own, proxied } : own)), ...settled });
    }
    const written = { dnsRecords: [...before.filter((own) => !sameName(own, host, domain)), { ...mine, written: true }], ...settled };
    if (step.kind === "none") {
      // A record the user made by hand is right as it is, and stays theirs.
      return save(rt, before.some((own) => isMine(own) && own.written) ? written : settled);
    }
    // Before the write: a record made just before a crash must still be known.
    await save(rt, { dnsRecords: [...before.filter((own) => !isMine(own)), mine] });
    if (signal.aborted) {
      await save(rt, { dnsRecords: before });
      signal.throwIfAborted();
    }
    try {
      if (step.kind === "create") await provider.create(call, host.zone, domain, ip, host.proxied);
      else await provider.update(call, host.zone, domain, step.record, ip, host.proxied);
    } catch (error) {
      signal.throwIfAborted();
      // Only the answer may have been lost. If nothing was written, a record the user now adds by hand is theirs.
      const now = await nextStep(provider, call, host, domain, ip, before).catch(() => null);
      signal.throwIfAborted();
      if (now?.kind !== "none") {
        if (now !== null) await save(rt, { dnsRecords: before });
        throw error;
      }
    }
    await save(rt, written);
  }

  /** Another deployment is at the same name and address, as when the user deleted this one and set the server up again. */
  const isInUse = (rt: Entry, own: ManagedDns): boolean => [...entries.values()].some(({ record, stage }) =>
    record.id !== rt.record.id && (record.hasResources || stage === "applying") && record.settings.domain === own.domain
    // Before its first deployment is through, only a server the user has can be known to have this address.
    && (record.outputs ? record.outputs.publicIp === own.ip : record.server !== null && (record.server.host === own.ip || sameHost(rt.record.server, record.server))));

  /** `asked`: the user wants the record that is there gone, whoever made it. */
  async function removeDns(rt: Entry, own: ManagedDns, asked: boolean, signal?: AbortSignal): Promise<void> {
    if (!isInUse(rt, own)) {
      const credentials = await dnsCredentials(rt, own.provider);
      if (!credentials) throw notConnected(own.provider);
      const gone = await removeOwn(deps.dns[own.provider], { credentials, ...(signal ? { signal } : {}) }, own, asked);
      if (!gone) throw refuse("The app is not sure that it made this record.", "If you don't need it any more, let the app delete it.");
    }
    await save(rt, { dnsRecords: rt.record.dnsRecords.filter((o) => o !== own) });
  }

  /** Deletes these records. One that cannot be deleted stays in the record, for the user to see. */
  async function clearDns(rt: Entry, owned: ManagedDns[], asked: boolean, signal?: AbortSignal): Promise<void> {
    let detail: string | undefined;
    for (const own of owned) {
      try {
        await removeDns(rt, own, asked, signal);
      } catch (error) {
        const { title, hint } = await toUserError(rt, error);
        detail = `${title} ${hint}`;
      }
    }
    const left = rt.record.dnsRecords.filter((own) => owned.includes(own));
    if (left.length > 0) throw new DeployError({ ...dnsLeftError(left, rt.record.hasResources), ...(detail ? { detail } : {}) });
  }

  // --- Terraform -------------------------------------------------------------

  /** The deployment's key as the provider knows it: with the public half that the machine was created with. */
  async function providerKey({ id, bootKey }: DeploymentRecord): Promise<KeyPair> {
    const keyPair = await store.keyPair(id);
    return bootKey === null ? keyPair : { ...keyPair, publicKey: bootKey };
  }

  /** What a plan or destroy runs with, for the recorded account only. `prepare`: also make the provider ready for a plan. */
  async function buildRun(
    rt: Entry, record: DeploymentRecord, { oidcClientSecret: clientSecret, answers = {}, gitToken }: Pick<DeploymentSecrets, "oidcClientSecret" | "answers" | "gitToken">,
    prepare: boolean, signal?: AbortSignal, leaves = record.restore?.moving,
  ): Promise<TerraformRun> {
    const adapter = adapterOf(rt);
    const credentials = await needCredentials(rt);
    await verifyAccount(rt);
    const keyPair = await providerKey(record);
    const ctx = { credentials, record, keyPair };
    const vars = adapter.vars(ctx, prepare ? await adapter.prepare(ctx) : {});
    return signedIn(rt, {
      root: record.target,
      folder: store.folder(record.id),
      vars,
      env: {
        ...adapter.env(credentials),
        TF_VAR_extra_env: JSON.stringify(deps.extraEnv(record, clientSecret, answers)),
        ...(record.privateRepository && gitToken ? { TF_VAR_git_token: gitToken } : {}),
      },
      redact: [...adapter.secretsOf(credentials), ...(clientSecret ? [clientSecret] : []), ...(gitToken ? [gitToken] : []), ...Object.values(answers), keyPair.privateKey],
      inUse: record.everApplied,
      ...(leaves ? { leaves } : {}),
      ...(signal ? { signal } : {}),
    });
  }

  /** With a sign-in from just now, at a provider where one lasts for an hour: a plan can wait for its review for longer. */
  async function signedIn(rt: Entry, tfRun: TerraformRun): Promise<TerraformRun> {
    const session = await adapterOf(rt).session?.(await needCredentials(rt));
    return session ? { ...tfRun, env: { ...tfRun.env, ...session }, redact: [...tfRun.redact, ...Object.values(session)] } : tfRun;
  }

  /** With the edits that are not deployed yet. */
  const secretAnswersOf = async (rt: Entry): Promise<Record<string, string>> => ({ ...(await store.secrets(rt.record.id)).answers, ...rt.pending?.answers });
  const clientSecretOf = async (rt: Entry): Promise<string | undefined> => (await store.secrets(rt.record.id)).oidcClientSecret;

  /** What the next deployment builds, with the token to read it. Throws when something is missing for that. */
  async function releaseFor(rt: Entry): Promise<Release> {
    const { hasResources, repository, branch, releaseCommit: commit, privateRepository } = rt.record;
    const recorded = { repository, branch, commit };
    const isRelease = (rt.pending?.settings ?? rt.record.settings).image.kind === "release";
    if (!isRelease) return recorded;
    if (rt.pending?.release) return rt.pending.release;
    // Nothing runs yet, so a draft gets the newest.
    const source = await sourceFor(rt);
    if (!hasResources) return source.release();
    if (source.latest().repository === repository) {
      // The old token may have expired, and a new machine has to download again.
      const { token } = source.release();
      return { ...recorded, ...(token ? { token } : {}) };
    }
    if (!privateRepository) return recorded;
    const { gitToken: token } = await store.secrets(rt.record.id);
    if (!token) {
      throw refuse("The access token for this server's repository is not on this computer any more.", `Install the update, which comes from the repository you use now. Or choose ${repository} in the ${sourceName(rt.record.product)} source settings again.`);
    }
    return { ...recorded, token };
  }

  /** What a server runs, with the token to read it. */
  async function releaseOf(rt: Entry): Promise<Release> {
    const { id, product, repository, branch, releaseCommit: commit, privateRepository, definition } = rt.record;
    const source = await sourceFor(rt);
    // The one in the source settings is the newer one.
    const token = source.latest().repository === repository ? source.release().token : privateRepository ? (await store.secrets(id)).gitToken : undefined;
    if (privateRepository && !token) {
      throw refuse("The access token for the staging server's repository is not on this computer any more.", `Choose ${repository} in the ${sourceName(product)} source settings again.`);
    }
    return { repository, branch, commit, ...(token ? { token } : {}), ...(definition ? { definition } : {}) };
  }

  /** Chooses another version for the plan that follows, and with `from` where updates come from after it. */
  async function moveTo(rt: Entry, release: Release, { from, older = false }: Pick<Pending, "from" | "older"> = {}): Promise<void> {
    const before = rt.pending;
    rt.pending = { ...before, release, from, older };
    await checkPlan(rt).catch((error: unknown) => {
      // A question or a need for email that is new in this version can only be answered while the version stays chosen.
      const asks = error instanceof InvalidSettings && Object.keys(error.fields).some((field) => field === "email" || field.startsWith(ANSWER_FIELD));
      if (!asks) rt.pending = before;
      emit(rt);
      throw error;
    });
  }

  /** Better now than after the server has been paid for. */
  async function checkRelease(rt: Entry): Promise<void> {
    const release = await releaseFor(rt);
    const { image } = rt.pending?.settings ?? rt.record.settings;
    const made = image.kind === "release" ? backupOf(rt)?.commit ?? release.commit : release.commit;
    if (made !== release.commit) {
      const ahead = await (await sourceFor(rt)).isAhead(release, made);
      if (ahead === null) throw refuse("The app could not compare this version with the one that made the backup.", "Check the internet connection, and that the backup and this deployment come from the same repository. Then try again.");
      // What a newer version stored may not fit an older one.
      if (!ahead) throw refuse("This version does not have everything that the one of the backup has.", "It may not be able to read the data. Choose the branch that the backup comes from, or check for a newer version.");
    }
    if (rt.record.product !== DEPLOYER.id || image.kind !== "release" || (rt.record.applied && release.commit === rt.record.releaseCommit)) return;
    if (await deps.deployerSource.hasDeployer(release) === false) {
      throw refuse("This version does not contain the Deployer as a server.", `Choose the public Deployer repository instead, or bring ${release.repository} up to date with it. Then try again.`);
    }
  }

  function setSteps(rt: Entry, steps: [id: string, label: string][], active: string, note?: string): void {
    const at = steps.findIndex(([id]) => id === active);
    const logs = new Map(rt.progress.map(({ id, log }) => [id, log]));
    rt.progress = steps.map(([id, label], i) => ({
      id, label, state: i < at ? "done" : i === at ? "active" : "pending", ...(id === active && note ? { note } : {}),
      ...(logs.get(id) ? { log: logs.get(id) } : {}),
    }));
    emit(rt);
  }

  const following = (rt: Entry, steps: ResourceSteps) => {
    const show = (tell = emit): void => {
      rt.progress = steps.steps();
      tell(rt);
    };
    show();
    return { onEvent: (e: TerraformEvent) => (steps.onEvent(e), show(e.kind === "progress" ? emitSoon : emit)), show };
  };

  /** Runs `work` with one step per kind of resource. */
  async function withResourceSteps(rt: Entry, { redact }: TerraformRun, planned: PlannedChange[], work: (onEvent: ResourceSteps["onEvent"]) => Promise<void>): Promise<void> {
    const steps = createResourceSteps(labeller(rt.record, adapterOf(rt)), planned, deps.now);
    const { onEvent, show } = following(rt, steps);
    const redactor = createRedactor(redact);
    try {
      await work((e) => onEvent({ ...e, message: redactor(e.message) }));
      steps.finish();
    } catch (error) {
      steps.fail();
      throw error;
    } finally {
      show();
    }
  }

  const ensureTools = (onPercent: (note: string) => void): Promise<void> => {
    let last = "";
    return terraform.ensure((fraction) => {
      const note = `${Math.floor(fraction * 100)}%`;
      if (note !== last) onPercent((last = note));
    });
  };

  async function readOutputs(rt: Entry, tfRun: TerraformRun): Promise<Pick<DeploymentRecord, "outputs" | "share">> {
    const outputs = await terraform.outputs(tfRun);
    const url = siteOrigin(rt);
    rt.script = outputs.install_script ?? null;
    if (isCloud(rt)) {
      if (!isIPv4(outputs.public_ip ?? "")) throw refuse("The new server's address could not be read.", "Review and deploy again; what exists already is kept.");
      return { outputs: { publicIp: outputs.public_ip!, url }, share: shareOf(rt.record, outputs.shared_data) };
    }
    // The install is done by now, so not finding the address must not undo it: the name given is the last resort.
    const host = rt.record.server?.host ?? "";
    const publicIp = await finisher.serverIpv4(await sshTarget(rt)).catch(() => null)
      ?? (isIPv4(host) ? host : (await deps.resolve4(host).catch(() => []))[0] ?? host);
    return { outputs: { publicIp, url }, share: null };
  }

  // --- Data servers that several deployments use ------------------------------

  /** The others with a database on its data server. */
  const usersOf = ({ record }: Entry): { name: string; here: boolean }[] =>
    (record.share?.used ?? []).filter((u) => !u.gone).flatMap(({ id, name }) => {
      const user = entries.get(id);
      // Only looked at: nothing of it is there yet.
      if (user && user.record.sharedData?.from !== record.id) return [];
      return [{ name: user?.record.settings.domain || name, here: user !== undefined }];
    });

  /** What the pages show about them. */
  function dataOf(rt: Entry): Pick<DeploymentView, "dataServers" | "dataServer" | "sharesData" | "restoring"> {
    const { record: { id, target, accountId, settings, sharedData } } = rt;
    const database = (rt.pending?.settings ?? settings).database;
    const servers = accountId === null ? [] : [...entries.values()].flatMap(({ record }) =>
      record.id !== id && record.target === target && record.accountId === accountId && hasRoom(record, id) && record.settings.database?.kind === "machine"
        ? [{ id: record.id, name: record.settings.domain, engine: record.settings.database.engine, region: record.settings.region }] : []);
    return {
      dataServers: servers, sharesData: usersOf(rt), restoring: rt.record.restore && { domain: backupOf(rt)?.domain ?? "", createdAt: backupOf(rt)?.createdAt ?? "", moving: rt.record.restore.moving !== undefined },
      dataServer: database?.kind === "shared" ? entries.get(database.from)?.record.settings.domain ?? (sharedData?.from === database.from ? sharedData.name : "a deployment that is not in the list") : null,
    };
  }

  /** While it is off, nothing answers there, and it can come back at another address. */
  const hasRoom = ({ share, hasResources, removing, move, off }: DeploymentRecord, id: string): boolean =>
    share !== null && hasResources && !removing && move === null && off === null && (share.used.length < DATA_SHARES || share.used.some((u) => u.id === id && !u.gone));

  /** Whether the database can go where the settings say. Once it is there, the other deployment may also be managed elsewhere. */
  function sharedNeeds({ record }: Entry, { database, region }: DeploymentSettings): FieldErrors {
    if (database?.kind !== "shared" || (record.everApplied && record.sharedData?.from === database.from)) return {};
    const other = entries.get(database.from)?.record;
    if (!other || other.id === record.id || other.target !== record.target || other.settings.database?.kind !== "machine" || other.settings.database.engine !== database.engine || !hasRoom(other, record.id)) {
      return { database: "This data server can't be used any more. Choose another place for the database." };
    }
    if (other.accountId !== record.accountId) return { database: `The data server of ${other.settings.domain} is in another account. Choose another place for the database.` };
    if (other.settings.region !== region) return { database: `The data server of ${other.settings.domain} is in another region. Choose the region ${other.settings.region}, or another place for the database.` };
    return {};
  }

  /** What the others show depends on this one. */
  function tellSharers({ record }: Entry): void {
    if (record.share || record.sharedData) for (const other of entries.values()) if (other.record.id !== record.id) emit(other);
  }

  /** Gives up its places on data servers, except on the one of `except`. */
  async function leaveData({ record: { id, sharedData, restore } }: Entry, except?: string): Promise<void> {
    for (const other of entries.values()) {
      const { share } = other.record;
      if (!share || other.record.id === except || !share.used.some((u) => u.id === id && !u.gone)) continue;
      // Without data in it, the next one can have it. During a move, there may be some in each.
      const used = sharedData?.from === other.record.id || restore?.moving ? share.used.map((u) => (u.id === id ? { ...u, gone: true } : u)) : share.used.filter((u) => u.id !== id);
      await save(other, { share: { ...share, used } });
      emit(other);
    }
  }

  /** Takes a place on the data server that the settings name, and sees to it that the password is known. */
  async function joinData(rt: Entry, { database }: DeploymentSettings): Promise<SharedData | null> {
    const { record } = rt;
    // What runs keeps its place until its data has moved.
    if (!record.everApplied) await leaveData(rt, database?.kind === "shared" ? database.from : undefined);
    if (database?.kind !== "shared") return null;
    const before = record.sharedData?.from === database.from ? record.sharedData : null;
    const known = before !== null && Boolean((await secretAnswersOf(rt))[DATABASE_PASSWORD]);
    const other = entries.get(database.from);
    if (!other?.record.share) {
      if (known) return before;
      throw refuse("The password of the database is not on this computer any more.", "It comes from the deployment that has the data server, and that one is not in the list.");
    }
    const { share, settings } = other.record;
    const { used, ...address } = share;
    const own = used.find((u) => u.id === record.id && !u.gone);
    const slot = before?.slot ?? own?.slot ?? Array.from({ length: DATA_SHARES }, (_, i) => i + 1).find((n) => used.every((u) => u.slot !== n));
    if (slot === undefined) throw refuse(`The data server of ${settings.domain} is full.`, "Choose another place for the database.");
    if (!own) await save(other, { share: { ...share, used: [...used, { slot, id: record.id, name: nameOf(rt), gone: false }] } });
    if (!known) {
      if (other.job) throw refuse(`${settings.domain} is being changed at the moment.`, "Its data server gives this product a database. Wait until that is done, then try again.");
      const key = (await terraform.outputs({ root: other.record.target, folder: store.folder(other.record.id), vars: {}, env: {}, redact: [], inUse: true })).data_shares_key;
      if (!key) throw refuse(`The data server of ${settings.domain} could not be read.`, "Choose another place for the database.");
      // As in terraform/modules/data-server.
      const answers = { [DATABASE_PASSWORD]: createHash("sha256").update(`${key}:${slot}`).digest("hex") };
      if (record.hasResources) rt.pending = { ...rt.pending, answers: { ...rt.pending?.answers, ...answers } };
      else await store.setAnswers(record.id, answers);
      await refreshSecretKinds(rt);
    }
    return { ...address, from: database.from, name: settings.domain, slot };
  }

  /** What an apply says about the data server. One from before they could be shared stays as it is, because its script runs only once. */
  function shareOf({ share, everApplied, restore, settings: { database } }: DeploymentRecord, output: string | undefined): DataShare | null {
    if (database?.kind !== "machine" || (everApplied && !share && !restore?.moving?.database)) return null;
    const { host, port, ...network } = (JSON.parse(output ?? "null") ?? {}) as Record<string, unknown>;
    if (typeof host !== "string" || typeof port !== "number") return share;
    return { host, port, network: network as Record<string, string>, used: share?.used ?? [] };
  }

  // --- Plan and apply --------------------------------------------------------

  /** Refuses to plan a sign-in whose secret this computer no longer has: it would lock everyone out. */
  async function needClientSecret(rt: Entry, settings: DeploymentSettings): Promise<void> {
    const { kind } = settings.signIn;
    if (kind === "builtin" || rt.pending?.clientSecret || (await clientSecretOf(rt))) return;
    if (kind === "workos") {
      throw new InvalidSettings({
        title: "The WorkOS API key is not on this computer.",
        hint: "Go to the sign-in settings, enter it and save. The server can't sign anyone in without it.",
      }, { clientSecret: "Enter the API key." });
    }
    if (rt.secretKnown || rt.pending?.secretKnown) return;
    rt.secretAsked = true;
    const message = "Enter the client secret again.";
    throw new InvalidSettings({
      title: "The client secret for your sign-in provider is not on this computer any more.",
      hint: "Go to the sign-in settings, enter it again and save. If your provider gave you none, save with the field empty.",
    }, { clientSecret: message });
  }

  /** What WorkOS sign-in needs beyond well-formed settings: without either, the server would not start. */
  async function workosNeeds(rt: Entry, { signIn, clientSecret }: SettingsInput): Promise<FieldErrors> {
    if (signIn.kind !== "workos") return {};
    // The image of an earlier release may lack the WorkOS package.
    if (rt.record.settings.signIn.kind !== "workos" && rt.pending?.release === undefined && canUpgrade(rt.record, newestOf(rt).commit)) {
      return { signIn: "This server runs an earlier version. Update it first, then choose WorkOS." };
    }
    return clientSecret ?? rt.pending?.clientSecret ?? (await clientSecretOf(rt)) ? {} : { clientSecret: "Enter the API key." };
  }

  /** What email needs beyond well-formed settings. `given`: the password in the form. */
  async function emailNeeds(rt: Entry, email: EmailSettings | null, given: string | undefined): Promise<FieldErrors> {
    if (!email) return {};
    // An earlier release would ignore the settings, and nobody would know why no email comes.
    if (rt.record.settings.email === null && rt.pending?.release === undefined && canUpgrade(rt.record, newestOf(rt).commit)) {
      return { email: "This server runs an earlier version. Update it first, then set up email." };
    }
    if (!needsPassword(email) || given) return {};
    const before = (rt.pending?.settings ?? rt.record.settings).email;
    const saved = accountOf(before) === accountOf(email) && (await secretAnswersOf(rt))[EMAIL_PASSWORD];
    return saved ? {} : { [answerField(EMAIL_PASSWORD)]: "Enter the password that belongs to this user name." };
  }

  /** The passwords of a database and a storage that the user has. `given`: what is in the form. */
  async function dataNeeds(rt: Entry, next: DeploymentSettings, given: Record<string, string>): Promise<FieldErrors> {
    const before = rt.pending?.settings ?? rt.record.settings;
    const saved = await secretAnswersOf(rt);
    const lacks = (secret: string, account: string, earlier: string): boolean => account !== "" && !given[secret] && !(account === earlier && saved[secret]);
    return {
      ...(lacks(DATABASE_PASSWORD, databaseAccount(next.database), databaseAccount(before.database)) ? { [answerField(DATABASE_PASSWORD)]: "Enter the password that belongs to this user name." } : {}),
      ...(lacks(STORAGE_SECRET, storageAccount(next.storage), storageAccount(before.storage)) ? { [answerField(STORAGE_SECRET)]: "Enter the secret access key that belongs to this access key ID." } : {}),
    };
  }

  /** What is in a database or a bucket stays there. A version that can't use it any more would start with nothing. */
  function lostData({ record }: Entry, product: Product): FieldErrors {
    if (!record.everApplied) return {};
    const lost = ([["database", "a database outside its server"], ["storage", "file storage outside its server"]] as const).filter(([key]) => record.settings[key] !== null && !product[key]);
    if (record.settings.database?.kind === "dynamodb" && product.database && !product.database.dynamodb) return { database: `This version of ${product.name} can't use DynamoDB, and this deployment has its data there.` };
    return Object.fromEntries(lost.map(([key, what]) => [key, `This version of ${product.name} can't use ${what}, and this deployment has its data there.`]));
  }

  const backupOf = ({ record: { restore } }: Entry): Backup | null => restore && deps.backups.get(restore.backup);
  /** The data of a backup needs the same kinds of places as before. */
  const backupNeeds = (rt: Entry, settings: DeploymentSettings): FieldErrors => {
    const backup = backupOf(rt);
    const moving = rt.record.restore?.moving;
    return !backup ? {} : moving ? strays(backup, infoOf(productOf(rt.record)), moving, rt.record.settings, settings) : misfits(backup, settings);
  };

  /** What has to be copied before a server that runs gets these settings. A move that has begun has its copy. */
  const movesWith = ({ record }: Entry, settings: DeploymentSettings): Moving | null => (record.everApplied && !record.restore ? movingTo(record.settings, settings) : null);

  function moveNeeds(rt: Entry, next: DeploymentSettings): FieldErrors {
    const moves = movesWith(rt, next);
    if (!moves) return {};
    const { record, pending } = rt;
    const about = infoOf(productOf(record));
    const users = moves.database ? usersOf(rt).map(({ name }) => name) : [];
    const general = record.settings.database?.kind === "dynamodb" ? "The app can't copy data while some of it is in Amazon DynamoDB."
      : movesFrom(record) === null ? "The data can't move right now. The site has to be up first."
        : pending?.release !== undefined && pending.release.commit !== record.releaseCommit ? "Install the update first, then move the data." : null;
    const database = moves.database ? databaseProblem(about, record.settings.database, next.database)
      ?? general ?? (users.length > 0 ? `${users.join(" and ")} ${users.length > 1 ? "keep their databases" : "keeps its database"} on this data server. Move or delete ${users.length > 1 ? "those" : "that"} first.` : null) : null;
    const storage = moves.files ? filesProblem(about, record.settings.storage, next.storage) ?? general : null;
    return { ...(database ? { database } : {}), ...(storage ? { storage } : {}) };
  }

  async function checkPlan(rt: Entry): Promise<void> {
    notRemoving(rt);
    notTaken(rt, rt.record.server);
    await needCredentials(rt);
    const settings = rt.pending?.settings ?? rt.record.settings;
    const product = comingProduct(rt);
    const fields = {
      ...deps.validateSettings(rt.record.target, settings, product),
      ...Object.fromEntries(missingAnswers(product, await secretAnswersOf(rt)).map((id) => [answerField(id), "This needs an answer."])),
      ...(await emailNeeds(rt, product.email ? settings.email : null, undefined)),
      ...(await dataNeeds(rt, supported(settings, product), {})), ...sharedNeeds(rt, settings), ...moveNeeds(rt, supported(settings, product)), ...lostData(rt, product), ...backupNeeds(rt, settings),
    };
    if (Object.keys(fields).length > 0) {
      throw new InvalidSettings({ title: "Some settings still need your attention.", hint: "Go back to the settings and correct them." }, fields);
    }
    await needClientSecret(rt, settings);
    await releaseFor(rt);
    const { dnsHost, domain } = settings;
    if (dnsHost && !isWritten(rt, dnsHost, domain) && !(await dnsCredentials(rt, dnsHost.provider))) {
      throw new InvalidSettings(notConnected(dnsHost.provider).user, { dnsHost: `Connect to ${DNS_NAMES[dnsHost.provider]} again.` });
    }
  }

  async function monthlyPrice(rt: Entry, settings: DeploymentSettings): Promise<number | null> {
    if (!isCloud(rt)) return null;
    const priceIn = (sizes = rt.options?.sizes) => sizes?.find((s) => s.value === settings.size)?.monthlyUsd;
    try {
      return priceIn() ?? priceIn((await adapterOf(rt).options(await needCredentials(rt), settings.region)).sizes) ?? null;
    } catch {
      return null;
    }
  }

  /** The addresses WorkOS still needs. A deployment that finished with these settings had them. */
  async function planWorkos(rt: Entry, settings: DeploymentSettings): Promise<PlanReview["workos"]> {
    const wanted = workosAddresses(settings);
    if (wanted.length === 0) return null;
    const { record, pending } = rt;
    const before = JSON.stringify(workosAddresses(record.settings));
    const sameAccount = pending?.clientSecret === undefined && record.settings.signIn.kind === "workos" && settings.signIn.kind === "workos"
      && record.settings.signIn.clientId === settings.signIn.clientId;
    if (record.applied && sameAccount && before === JSON.stringify(wanted)) return null;
    const found = await deps.workos.check(pending?.clientSecret ?? (await clientSecretOf(rt)) ?? "", wanted);
    return found.add.length + found.byHand.length > 0 ? found : null;
  }

  /** `anew`: with a new server in the place of the old one. */
  async function planJob(rt: Entry, signal: AbortSignal, anew = false): Promise<void> {
    await stopFollow(rt);
    const steps: [string, string][] = [
      ["tools", "Getting the deployment tool ready"],
      ["check", isCloud(rt) ? "Checking your account" : "Checking the settings"],
      ["plan", "Working out what will change"],
    ];
    Object.assign(rt, { stage: "planning", error: null, review: null, planned: null, finishing: null, progress: [] });
    setSteps(rt, steps, "tools");
    note(rt, "Looking for the deployment tool on this computer.");
    await restTemplates(rt);
    if (rt.pending?.release !== undefined) {
      await store.refreshTemplates(rt.record.id);
      await readTemplates(rt);
    }
    let downloading = false;
    await ensureTools((percent) => {
      if (!downloading && percent !== "100%") note(rt, "Downloading the deployment tool.");
      downloading = true;
      setSteps(rt, steps, "tools", percent);
    });
    note(rt, "The deployment tool is ready.");

    setSteps(rt, steps, "check");
    note(rt, "Looking up which version to install.");
    const settings = rt.pending?.settings ?? rt.record.settings;
    await checkRelease(rt);
    const release = await releaseFor(rt);
    note(rt, settings.image.kind === "custom" ? `Image: ${settings.image.image}` : `Version ${release.commit.slice(0, 7)} from ${release.repository}, branch ${release.branch}`);
    // SSH is needed until the first deployment has finished; afterwards it stays as the user left it.
    const moves = movesWith(rt, settings);
    const wantsSsh = isCloud(rt) && (!rt.record.outputs || rt.record.sshCidr !== "" || moves !== null || rt.record.restore !== null);
    let sshCidr = wantsSsh ? `${await finisher.publicIpv4()}/32` : rt.record.sshCidr;
    // Under a new name, or without the proxy, the site must open the usual way first.
    const staysLimited = isLimited(rt.record) && wantsLimit(rt.record, settings) && settings.domain === rt.record.settings.domain;
    const webLimit = staysLimited ? await deps.cloudflareRanges() ?? rt.record.webLimit : [];
    let webSelf = staysLimited && sshCidr === "" ? `${await finisher.publicIpv4()}/32` : "";
    const sharedData = await joinData(rt, settings);
    let candidate = { settings, ...pinned(release, rt), sshCidr, webLimit, webSelf, sharedData };
    const secrets = { oidcClientSecret: rt.pending?.clientSecret ?? (await clientSecretOf(rt)), answers: await secretAnswersOf(rt), gitToken: release.token };
    note(rt, isCloud(rt) ? `Checking your sign-in details and the account${rt.record.accountLabel ? ` ${rt.record.accountLabel}` : ""}.` : "Checking the settings for your server.");
    let { bootKey } = rt.record;
    // What a provider checks before it makes a new database, it has to check for a move too.
    const fresh = moves ? { applied: false } : {};
    // What moves starts on a new server, as the data of a backup does. One that is off may have no server to replace.
    const replace = (anew || moves) && !rt.record.off ? MACHINE_AT[rt.record.target] : undefined;
    const runWith = async (): Promise<TerraformRun> => ({
      ...await buildRun(rt, { ...rt.record, ...candidate, ...fresh, bootKey }, secrets, true, signal, moves ?? undefined), ...(replace ? { replace } : {}),
    });
    let tfRun = await runWith();
    if (settings.project) note(rt, `Checking the project ${settings.project.name}.`);
    const project = await planProject(rt, { ...rt.record, ...candidate });
    if (settings.dnsHost) note(rt, `Checking the address record for ${settings.domain} at ${DNS_NAMES[settings.dnsHost.provider]}.`);
    const dns = await planDns(rt, settings, signal);
    if (settings.signIn.kind === "workos") note(rt, "Checking the addresses at WorkOS.");
    const workos = await planWorkos(rt, settings);
    note(rt, "All checks passed.");

    setSteps(rt, steps, "plan");
    let changes = await terraform.plan(tfRun, noting(rt, tfRun));
    if (bootKey !== null && changes.some(isNewMachine)) {
      // The new one must let in the key the app has now, not the one that was replaced.
      bootKey = null;
      tfRun = await runWith();
      changes = await terraform.plan(tfRun, noting(rt, tfRun));
    }
    // Then the app has to sign in to the server, and not only to the provider.
    const closes = isCloud(rt) && sshCidr === "" && isInPlace(changes);
    if (closes) {
      sshCidr = `${await finisher.publicIpv4()}/32`;
      webSelf = "";
      candidate = { ...candidate, sshCidr, webSelf };
      tfRun = await runWith();
      changes = await terraform.plan(tfRun, noting(rt, tfRun));
    }
    if (changes.length === 0 && dns === null && workos === null && project === null && rt.record.hasResources) return adopt(rt, tfRun, release, candidate);

    const monthlyUsd = await monthlyPrice(rt, settings);
    rt.planned = { run: tfRun, changes, dns, workos, settings, release, sshCidr, webLimit, webSelf, bootKey, sharedData, moves, closes };
    rt.review = toReview(changes, labeller(rt.record, adapterOf(rt)), monthlyUsd, adapterOf(rt).pricingUrl, dns, workos, project, sourceChange(rt, release), moves, settings.size !== rt.record.settings.size);
    rt.progress = [];
    rt.stage = "review";
  }

  /** What the plan says about where the code comes from. */
  function sourceChange({ record, pending }: Entry, { repository, branch, commit }: Release): PlanReview["source"] {
    if (!pending?.release || !record.hasResources) return null;
    if (repository === record.repository && branch === record.branch && !pending.older) return null;
    return { from: { repository: record.repository, branch: record.branch, commit: record.releaseCommit }, to: { repository, branch, commit }, older: pending.older ?? false };
  }

  async function commitPending(rt: Entry, release: Release, patch: Partial<DeploymentRecord>): Promise<void> {
    if ((release.token ?? "") !== ((await store.secrets(rt.record.id)).gitToken ?? "")) await store.setGitToken(rt.record.id, release.token ?? "");
    if (rt.pending?.clientSecret !== undefined) {
      await store.setClientSecret(rt.record.id, rt.pending.clientSecret);
      await refreshSecretKinds(rt);
    }
    if (rt.pending?.answers) {
      await store.setAnswers(rt.record.id, rt.pending.answers);
      await refreshSecretKinds(rt);
    }
    await save(rt, patch);
    if (rt.pending?.from !== undefined) rt.own = rt.pending.from;
    rt.secretKnown ||= rt.pending?.secretKnown ?? false;
    rt.pending = null;
  }

  /** Before an apply starts: from here on, a DNS record at this address may be the deployment's own. */
  const attempting = ({ attemptedDns }: DeploymentRecord, { domain, dnsZone }: DeploymentSettings) => ({
    attemptedDns: [...(attemptedDns ?? []).filter((own) => own.domain !== domain || own.dnsZone !== dnsZone), { domain, dnsZone }],
  });
  /** What a finished apply leaves in the record. */
  const deployed = ({ settings: { domain, dnsZone } }: DeploymentRecord) =>
    ({ applied: true, everApplied: true, deployedDns: { domain, dnsZone }, attemptedDns: null });

  /** The plan is empty: what exists already is what was asked for. */
  async function adopt(rt: Entry, tfRun: TerraformRun, release: Release, candidate: Partial<DeploymentRecord>): Promise<void> {
    await commitPending(rt, release, { ...candidate, ...(rt.record.off ? { off: null, ready: false } : {}) });
    if (rt.record.applied) {
      await terraform.discard(tfRun.folder);
      await save(rt, deployed(rt.record));
    } else {
      // An apply was cut short after its last resource. This one records the outputs.
      await save(rt, attempting(rt.record, rt.record.settings));
      await terraform.apply(tfRun, noting(rt, tfRun));
      await save(rt, { ...(await readOutputs(rt, tfRun)), ...deployed(rt.record), ready: false });
    }
    settle(rt);
  }

  /** The project the server still has to be moved to, at a provider where Terraform does not see to that. */
  async function planProject(rt: Entry, record: DeploymentRecord): Promise<PlanReview["project"]> {
    const adapter = adapterOf(rt);
    if (!record.settings.project || !adapter.planProject) return null;
    return adapter.planProject({ credentials: await needCredentials(rt), record, keyPair: await providerKey(record) });
  }

  /** After every apply, because a new server starts in the default project. A failure does not undo a server that works. */
  async function placeInProject(rt: Entry): Promise<void> {
    const adapter = adapterOf(rt);
    const { settings: { project } } = rt.record;
    if (!project || !adapter.placeInProject) return;
    try {
      const placed = await adapter.placeInProject({ credentials: await needCredentials(rt), record: rt.record, keyPair: await providerKey(rt.record) });
      if (!isDeepStrictEqual(placed, project)) await save(rt, { settings: { ...rt.record.settings, project: placed } });
    } catch (error) {
      const { title, hint, detail } = await toUserError(rt, error);
      rt.problem = {
        title: `The server could not be moved to the project ${project.name}.`,
        hint: `${title} ${hint} The server itself is not affected. To try again, change the settings and check the plan.`,
        ...(detail ? { detail } : {}),
      };
    }
  }

  async function applyJob(rt: Entry, signal: AbortSignal): Promise<void> {
    const { run: planRun, changes, settings, release, sshCidr, webLimit, webSelf, bootKey, dns, workos, sharedData, moves, closes } = rt.planned!;
    const newMachine = changes.some(isNewMachine);
    rt.planned = null;
    rt.review = null;
    const host = sharedData && rt.record.sharedData?.from !== sharedData.from ? entries.get(sharedData.from) : null;
    if (host === undefined || (host && !hasRoom(host.record, rt.record.id))) throw refuse("The data server was deleted or turned off after this plan was made.", "Choose another place for the database, then check the plan again.");
    if (host && host.record.share?.host !== sharedData?.host) throw refuse("The data server has another address since this plan was made.", "Check the plan again.");
    rt.stage = "applying";
    rt.setupUrl = null;
    rt.givenUp = false;
    emit(rt);
    let copy: string | null = null;
    if (moves) {
      if (moves.database) notShared(rt);
      try {
        copy = await copyToMove(rt, moves, settings, planRun, changes, signal);
      } catch (error) {
        // Nothing has changed yet, so the product starts again where it was. What was asked for stays, to try it again.
        const result = await failed(rt, error);
        // Otherwise it starts first, and then this happens: see startFollow.
        if (rt.record.ready && rt.closes) await changeFirewall(rt, { sshCidr: "" }, signal).then(() => save(rt, { sshCidr: "" })).catch(() => undefined);
        if (rt.record.ready) rt.closes = false;
        settle(rt);
        keepProblem(rt, result);
        return;
      }
    }
    const tfRun = await signedIn(rt, { ...planRun, signal });
    // First, and before anything is recorded: a server that starts without them lets nobody sign in.
    if (workos && workos.add.length > 0) await deps.workos.add(rt.pending?.clientSecret ?? (await clientSecretOf(rt)) ?? "", workos.add);
    const { installDue } = rt.record;
    // The server that was being changed goes away, and so does the reason to keep remote access on.
    if (newMachine && installDue?.closes) rt.closes = true;
    await commitPending(rt, release, {
      installDue: newMachine || !(installDue || isInPlace(changes)) ? null : { closes: closes || (installDue?.closes ?? false) },
      settings, ...pinned(release, rt), sshCidr, webLimit, webSelf, bootKey, sharedData, webCheck: webLimit.length > 0, hasResources: true, applied: false, ready: false, off: null, ...attempting(rt.record, settings),
      dnsReplaces: dns?.replaces ?? null,
      dnsProxyAgreed: dns?.proxyOnly ?? false,
      ...(newMachine ? { hostKey: null, installFailed: false, restore: rt.record.restore && { ...rt.record.restore, begun: false } } : {}),
      ...(moves && copy ? { restore: { backup: copy, begun: false, moving: moves }, ...(moves.database ? { share: null } : {}) } : {}),
    });
    tellSharers(rt);
    await store.settleTemplates(rt.record.id).catch(() => undefined);
    const replaced = changes.filter(({ action }) => action === "replace").map(({ address }) => address);
    const adapter = adapterOf(rt);
    if (adapter.stopToReplace && replaced.length > 0) {
      setSteps(rt, [["stop", "Shutting down the old server"]], "stop");
      await adapter.stopToReplace(await powerContext(rt, signal), replaced);
    }
    await withResourceSteps(rt, tfRun, shownChanges(changes), (onEvent) => terraform.apply(tfRun, onEvent));
    await save(rt, { ...(await readOutputs(rt, tfRun)), ...deployed(rt.record) });
    tellSharers(rt);
    await placeInProject(rt);
    settle(rt);
  }

  // --- Connect and settings --------------------------------------------------

  /** After the user changed something: the reviewed plan is stale, and an old failure is beside the point. */
  async function afterEdit(rt: Entry): Promise<void> {
    if (rt.stage === "review") {
      await terraform.discard(store.folder(rt.record.id));
      await restTemplates(rt);
      settle(rt);
    } else if (rt.stage === "failed" && isSound(rt)) settle(rt);
    else emit(rt);
  }

  async function connectCloud(rt: Entry, credentials: Exclude<Credentials, { target: "server" }>, remember: boolean, everywhere: boolean, submitted: string[]): Promise<ConnectOutcome> {
    if (remember && !deps.canRemember()) {
      throw refuse("This computer cannot store your sign-in details safely.", "Turn off the option to remember them, and connect again.");
    }
    let accepted: StoredCredentials;
    if (credentials.target === "gcp" && "identityProvider" in credentials) {
      const privateKey = await googleKeyOf(rt);
      if (!privateKey) throw refuse("The app has no key for Google Cloud yet.", "Download the public key file here first, and give it to the identity provider in Google Cloud.");
      accepted = { ...credentials, privateKey };
    } else if (credentials.target === "gcp") {
      const serviceAccountJson = await deps.picker.read(credentials.keyFileRef);
      submitted.push(serviceAccountJson);
      accepted = { target: "gcp", serviceAccountJson };
    } else {
      if (credentials.target === "digitalocean") submitted.push(credentials.token);
      else if (credentials.target === "azure") submitted.push(credentials.clientSecret);
      else if (credentials.kind === "keys") submitted.push(credentials.secretAccessKey, credentials.sessionToken ?? "");
      accepted = credentials;
    }
    const outcome = await acceptCloud(rt, accepted, remember, everywhere);
    if ("keyFileRef" in credentials) deps.picker.release(credentials.keyFileRef);
    // It is with the details now, and goes when they are not to be remembered.
    if ("privateKey" in accepted) await store.setGoogleKey(rt.record.id, "");
    return outcome;
  }

  /** The app's own key for Google Cloud: the one it signs in with, or the one that the user is giving to Google. */
  async function googleKeyOf(rt: Entry): Promise<string | undefined> {
    const { credentials, googleKey } = await store.secrets(rt.record.id);
    return googleKey ?? (credentials && "privateKey" in credentials ? credentials.privateKey : undefined);
  }

  /** Checks the details and keeps them for this deployment and, if asked, for the others that had the same ones. */
  async function acceptCloud(rt: Entry, accepted: StoredCredentials, remember: boolean, everywhere: boolean): Promise<ConnectOutcome> {
    const account = await adapterOf(rt).verify(accepted);
    const { accountId, accountLabel } = account;
    const recorded = rt.record;
    if (recorded.hasResources && !isRecordedAccount(recorded, account)) {
      throw refuse(
        "This is a different account.",
        `The deployment lives in "${recorded.accountLabel}", but these details are for "${accountLabel}". Connect with the original account.`,
      );
    }
    const others = everywhere ? await sharing(rt, cloudKey) : [];
    await store.setCredentials(rt.record.id, accepted, remember);
    if (recorded.accountId !== accountId || recorded.accountLabel !== accountLabel) await save(rt, { accountId, accountLabel });
    rt.options = null;
    for (const other of others) {
      // Another account can't manage what this one has, so it keeps its details.
      if (!isRecordedAccount(other.record, account)) continue;
      const { id } = other.record;
      const kept = (await store.secretsKind(id)) === "remembered";
      if (!entries.has(id)) continue;
      await store.setCredentials(id, accepted, kept);
      other.options = null;
      await refreshSecretKinds(other);
      emit(other);
      // What runs there now looks after this itself.
      if (!other.busy) retryWatch(other);
    }
    return { kind: "connected", accountLabel };
  }

  /** Checks the details for a DNS provider and keeps them, as acceptCloud(). */
  async function acceptDns(rt: Entry, credentials: DnsCredentials, remember: boolean, everywhere: boolean): Promise<DnsZone[]> {
    const { provider } = credentials;
    const zones = await deps.dns[provider].zones({ credentials });
    const others = everywhere ? await sharing(rt, dnsKey(provider)) : [];
    await store.setDnsCredentials(rt.record.id, credentials, remember);
    await refreshSecretKinds(rt);
    emit(rt);
    for (const other of others) {
      const { id, settings, dnsRecords } = other.record;
      // These may be for another account: a deployment keeps its details when they don't reach its zone.
      const used = [settings.dnsHost, other.pending?.settings?.dnsHost, ...dnsRecords].filter((host) => host?.provider === provider);
      if (!used.every((host) => zones.some((zone) => zone.id === host!.zone.id))) continue;
      const kept = await store.remembersDns(id, provider);
      if (!entries.has(id)) continue;
      await store.setDnsCredentials(id, credentials, kept);
      await refreshSecretKinds(other);
      emit(other);
    }
    return zones;
  }

  async function connected(rt: Entry): Promise<void> {
    await refreshSecretKinds(rt);
    await afterEdit(rt);
    retryWatch(rt);
    if (rt.stage === "off") keepOff(rt);
  }

  /** It may have stopped for want of the new details. */
  function retryWatch(rt: Entry): void {
    if (rt.stage !== "ready" || limitHolds(rt)) return;
    watchWeb(rt);
    emit(rt);
  }

  // --- Sign-in details that several deployments use ----------------------------
  // Each deployment keeps its own copy. That way one can be deleted, or get its own details, without the others.

  type KeyOf = (rt: Entry) => Promise<StoredCredentials | DnsCredentials | null>;
  const cloudKey: KeyOf = async (rt) => (isCloud(rt) ? credentialsOf(rt) : null);
  const dnsKey = (provider: DnsProviderId): KeyOf => (rt) => dnsCredentials(rt, provider);

  /** The other deployments with the same details. */
  async function sharing(rt: Entry, keyOf: KeyOf): Promise<Entry[]> {
    const mine = await keyOf(rt);
    if (!mine) return [];
    const same: Entry[] = [];
    for (const other of [...entries.values()]) if (other !== rt && isDeepStrictEqual(await keyOf(other), mine)) same.push(other);
    return same;
  }

  const nameOf = (rt: Entry): string => rt.record.settings.domain || `a ${viewOf(rt).about.name} server without an address`;

  /** The deployment whose saved details the user picked. */
  function lender(from: string): Entry {
    const rt = entries.get(from);
    if (!rt) throw keyGone();
    return rt;
  }
  const keyGone = (): DeployError => refuse("This saved key is no longer there.", "Go back and connect again, or enter a different key.");

  async function connectServer(rt: Entry, credentials: Extract<Credentials, { target: "server" }>, submitted: string[]): Promise<ConnectOutcome> {
    const host = credentials.host.trim();
    const known = sameHost(rt.record.server, { host });
    if (rt.record.hasResources && !known) {
      throw refuse(
        "This is a different server.",
        `The deployment is on ${rt.record.server?.host}. To use another server, set up a new deployment.`,
      );
    }
    const server = { host, port: credentials.port, user: credentials.user };
    notTaken(rt, server);
    const { auth } = credentials;
    let privateKey: string | undefined;
    if (auth.kind === "password") submitted.push(auth.password);
    else {
      privateKey = await deps.picker.read(auth.keyFileRef);
      submitted.push(privateKey, auth.passphrase ?? "");
    }
    const appKey = await store.keyPair(rt.record.id);
    const connect = (acceptedFingerprint = credentials.acceptedFingerprint) => deps.onboarding.connect({
      product: comingProduct(rt),
      credentials: { ...credentials, host, ...(acceptedFingerprint === undefined ? {} : { acceptedFingerprint }) },
      ...(privateKey === undefined ? {} : { privateKey }),
      appKey,
    });
    // The user confirmed this one before; only another one needs their answer.
    const pinned = known && rt.record.server?.port === credentials.port ? rt.record.hostKey : null;
    let outcome = await connect();
    if (outcome.kind === "confirmHostKey" && outcome.fingerprint === pinned) outcome = await connect(pinned);
    if (outcome.kind === "confirmHostKey") {
      const { fingerprint } = outcome;
      return { kind: "confirmHostKey", fingerprint, ...(pinned !== null && pinned !== fingerprint ? { previous: pinned } : {}) };
    }
    await save(rt, {
      server,
      hostKey: outcome.hostKey ?? credentials.acceptedFingerprint ?? pinned,
      accountLabel: outcome.accountLabel,
    });
    if (auth.kind === "keyFile") deps.picker.release(auth.keyFileRef);
    return { kind: "connected", accountLabel: outcome.accountLabel };
  }

  /** What an existing machine cannot take: it would lose the documents or strand the machine. */
  function fixedSettings(rt: Entry, next: DeploymentSettings): FieldErrors {
    const now = rt.record.settings;
    const fields: FieldErrors = {};
    if (!rt.record.hasResources || !isCloud(rt)) return fields;
    const message = "This cannot change once the server exists. Set up a new deployment instead.";
    for (const key of ["name", "region", "zone"] as const) if (next[key] !== now[key]) fields[key] = message;
    if (!canSetProject(rt) && !isDeepStrictEqual(next.project, now.project)) fields.project = "This server runs an earlier version. Update it first, then choose a project.";
    // Until an apply has finished, the recorded size is only what was asked for, and may be why it failed.
    if (rt.record.everApplied && next.diskGb !== now.diskGb) {
      fields.diskGb = `The size of the documents disk cannot change once the server exists. It has ${now.diskGb} GB.`;
    }
    if (rt.record.everApplied && next.database?.kind === "machine" && now.database?.kind === "machine" && next.database.diskGb !== now.database.diskGb) {
      fields.databaseDisk = `The size of this disk cannot change once the server exists. It has ${now.database.diskGb} GB.`;
    }
    return fields;
  }

  // --- Start-up --------------------------------------------------------------

  const loaded = (async () => {
    for (let record of await store.list()) {
      if (record.applied && record.deployedDns === null) {
        // From before this was kept. Without it, the record the app made itself would look like someone else's.
        record = { ...record, ...deployed(record) };
      }
      const rt = entryFor(record);
      if (record.move) {
        // Once it is accepted, nothing but the record may be left. The app may have been closed before that was so.
        if (record.move.state === "done") await store.strip(record.id).catch(() => undefined);
        await refreshSecretKinds(rt).catch(() => undefined);
        entries.set(record.id, rt);
        settle(rt);
        continue;
      }
      try {
        // Nothing runs an older configuration yet, so a draft simply follows the app.
        if (!record.hasResources) await store.refreshTemplates(record.id);
        // An update that was planned, but not carried out.
        else if (record.hasResources) await store.settleTemplates(record.id);
        await refreshSecretKinds(rt);
      } catch {
        // Still list it: the user must be able to see, and remove, what exists.
      }
      entries.set(record.id, rt);
      settle(rt);
    }
  })();
  loaded.catch(() => undefined);

  /** Begins as `now`, so that a token can stay and another product is refused, and ends where `input` says. Saved nowhere yet. */
  async function sourceAt(now: Source, product: ProductId, input: SourceInput): Promise<Source> {
    const { token: state } = now.view();
    const source = deps.openSource({
      ...now.latest(), commit: now.latest().commit ?? "", needsToken: state !== "none", name: sourceName(product), ...(state === "saved" ? { token: now.release().token } : {}),
    });
    await source.save(input);
    return source;
  }

  /** For a deployment that does not exist yet: there is nothing to plan, and no data that has to fit. */
  const chooseSource = (id: string, input: SourceInput | "common"): Promise<Result<null>> => run(id, async (rt, submitted) => {
    if (input !== "common" && input.token) submitted.push(input.token);
    const { record } = rt;
    const own = input === "common" ? null : await sourceAt(await sourceFor(rt), record.product, input);
    const { repository, branch, commit, definition } = (own ?? sourceOf(record.product)).latest();
    const token = own?.release().token;
    await store.setGitToken(id, token ?? "");
    await save(rt, { repository, branch, releaseCommit: commit ?? "", definition: definition ?? record.definition, privateRepository: token !== undefined, ownSource: own !== null });
    rt.own = own;
    await afterEdit(rt);
    return null;
  });

  const switchRunning = (id: string, input: SourceInput | "common", older: boolean): Promise<Result<null>> => start(id, async (rt) => {
    mayChange(rt, true);
    const { record } = rt;
    if (!record.applied) throw refuse("This server is not set up yet.", "Finish the deployment first.");
    if ((rt.pending?.settings ?? record.settings).image.kind !== "release") throw refuse("This server runs an image that you chose.", "Choose the standard release in the settings first.");
    const now = await sourceFor(rt);
    let source: Source;
    if (input === "common") {
      source = sourceOf(record.product);
    } else {
      source = await sourceAt(now, record.product, input);
    }
    const release = source.release();
    const own = input !== "common";
    // A new token alone is worth a deployment: the server has a copy of it.
    if (own === record.ownSource && !(own && input.token) && release.repository === record.repository && release.branch === record.branch && release.commit === record.releaseCommit) {
      throw refuse("This server runs the newest version from there already.", "There is nothing to change.");
    }
    // The data stays on the server, and a product converts it forward only.
    const ahead = release.commit === record.releaseCommit || await source.isAhead(release, record.releaseCommit);
    if (ahead !== true && !older) {
      throw new InvalidSource({
        [OLDER_FIELD]: ahead === false ? "This branch does not have everything that the server runs now." : "The app could not find out whether this branch has everything that the server runs now.",
      }, { title: "The data on the server may not fit this version.", hint: "Nothing was changed. Read the warning, then decide." });
    }
    await moveTo(rt, release, { from: own ? source : null, older: ahead !== true });
  }, planJob, input === "common" || !input.token ? [] : [input.token]);

  async function forgetEntry(rt: Entry): Promise<void> {
    const { id } = rt.record;
    rt.watch?.abort.abort();
    if (rt.poll) clearTimeout(rt.poll);
    await store.remove(id);
    entries.delete(id);
    deps.onRemoved(id);
  }

  return {
    async appInfo() {
      return { edition: deps.edition, version: deps.version, platform: deps.platform, canRemember: deps.canRemember() };
    },

    products: async () => [DRAFTMESH, DEPLOYER, ...shelf.products()].map(infoOf),
    listedProducts: async () => [...CATALOG],

    async addProduct(input) {
      try {
        const product = await shelf.add(input);
        // It may have been here before, with servers that are still in the list.
        await loaded;
        for (const rt of entries.values()) if (rt.record.product === product.id) emit(rt);
        return { ok: true, value: infoOf(product) };
      } catch (error) {
        return failed(null, error, input.token ? [input.token] : []);
      }
    },

    async removeProduct(product) {
      try {
        await loaded;
        if (isBuiltIn(product)) throw refuse("This product can't be removed.", "It comes with the Deployer.");
        if ([...entries.values()].some(({ record }) => record.product === product)) {
          throw refuse("A deployment still uses this product.", "Delete its servers, or remove them from the list, first.");
        }
        shelf.remove(product);
        return { ok: true, value: null };
      } catch (error) {
        return failed(null, error);
      }
    },

    source: async (product) => sourceView(product),

    async saveSource(input, product = DRAFTMESH.id) {
      try {
        await sourceOf(product).save(input);
        for (const rt of entries.values()) emit(rt);
        return { ok: true, value: sourceView(product) };
      } catch (error) {
        return failed(null, error, input.token ? [input.token] : []);
      }
    },

    async checkSource(product = DRAFTMESH.id) {
      const source = sourceOf(product);
      await loaded;
      const before = source.latest().commit;
      const own = [...entries.values()].filter(({ record }) => record.product === product && record.ownSource && record.move?.state !== "done");
      await Promise.all([source.check(), ...own.map(async (rt) => {
        await rt.own?.check();
        emit(rt);
      })]);
      if (source.latest().commit !== before) for (const rt of entries.values()) emit(rt);
      return sourceView(product);
    },

    async list() {
      await loaded;
      return [...entries.values()].map((rt) => viewOf(rt));
    },

    documentation: handbook,

    draftmesh: async () => deps.draftmesh.view(),
    connectDraftmesh: (address) => withDraftmesh(async () => { await deps.draftmesh.connect(address); return null; }),
    draftmeshWorkspaces: () => withDraftmesh(() => deps.draftmesh.workspaces()),
    openDraftmesh: () => withDraftmesh(async () => { await deps.draftmesh.open(); return null; }),
    disconnectDraftmesh: () => withDraftmesh(async () => { deps.draftmesh.disconnect(); return null; }),
    async saveToDraftmesh(pictures, place) {
      const written = await handbook();
      if (!written.ok) return written;
      const given = new Set(pictures.map(({ name }) => name));
      // A deployment came or went while the page was open.
      if (given.size !== pictures.length || given.size !== written.value.pictures.length || written.value.pictures.some(({ name }) => !given.has(name))) {
        return { ok: false, error: { title: "Your deployments have changed meanwhile.", hint: "Go back, open this page again, then save." } };
      }
      if (pictures.some(({ png }) => !png.startsWith(PNG))) throw new Error("Invalid picture");
      return withDraftmesh(() => deps.draftmesh.save(written.value, pictures, place));
    },
    finishDraftmesh: (person, answer) => deps.draftmesh.finish(person, answer),
    revoked: (person) => deps.draftmesh.forget(person),

    async create(target, product = DRAFTMESH.id, environment, input, usage, backupId) {
      try {
        await loaded;
        // Read first: when that fails, nothing is added.
        const own = input ? await sourceAt(sourceOf(product), product, input) : null;
        const token = own?.release().token;
        const taken = new Set([...entries.values()].filter((e) => e.record.target === target).map((e) => viewOf(e).settings.name));
        const newest = (own ?? sourceOf(product)).latest();
        const definition = newest.definition ?? null;
        const about = productOf({ product, definition });
        const { signIn } = about;
        const backup = backupId === undefined ? null : deps.backups.get(backupId);
        if (backupId !== undefined && backup?.product !== product) throw refuse("This backup is not here any more.", "Go back to the list of backups and choose another one.");
        const start = usage && startingWith(usage, infoOf(about), target);
        // The provider's console shows it, and 40 characters is the most every provider takes.
        const suffix = environment ? { dev: "-dev", staging: "-staging", production: "-prod" }[environment] : "";
        const first = `${product === DEPLOYER.id ? "draftmesh-deployer" : product}${suffix}`;
        let name = first;
        for (let n = 2; taken.has(name); n += 1) name = `${first}-${n}`;
        const id = randomUUID();
        const shared = backup?.settings.database?.kind === "shared" ? entries.get(backup.settings.database.from)?.record : undefined;
        const record: DeploymentRecord = {
          version: 1,
          id,
          product,
          definition,
          target,
          environment: environment ?? null,
          usage: usage ?? null,
          createdAt: deps.now().toISOString(),
          settings: backup ? supported(startFrom(backup, target, name, shared !== undefined && hasRoom(shared, id)), about) : {
            domain: "", name, region: "", zone: "", size: "", diskGb: start?.diskGb ?? 20, project: null, dnsZone: "", dnsHost: null, onlyCloudflare: true,
            signIn: signIn.builtin || !signIn.oidc ? { kind: "builtin" } : { kind: "oidc", issuer: "", clientId: "", name: "" },
            image: { kind: "release" }, allowedNetworks: [], answers: {}, email: null,
            database: start?.database ?? null, storage: start?.storage ?? null,
          },
          accountLabel: null,
          accountId: null,
          // Until its first plan, what the view shows.
          releaseCommit: newest.commit ?? "",
          repository: newest.repository,
          branch: newest.branch,
          ownSource: own !== null,
          privateRepository: token !== undefined,
          hasResources: false,
          applied: false,
          everApplied: false,
          deployedDns: null,
          attemptedDns: null,
          dnsRecords: [],
          dnsReplaces: null,
          dnsProxyAgreed: false,
          removing: false,
          off: null,
          restore: backup && { backup: backup.id, begun: false },
          installFailed: false,
          installDue: null,
          ready: false,
          sshCidr: "",
          webLimit: [],
          webSelf: "",
          webCheck: false,
          server: null,
          hostKey: null,
          share: null,
          sharedData: null,
          outputs: null,
          move: null,
          takeover: null,
          bootKey: null,
        };
        const rt = entryFor(record);
        rt.own = own;
        // Listed first, so that two quick calls do not pick the same name.
        entries.set(record.id, rt);
        try {
          await store.save(record);
          if (token) await store.setGitToken(record.id, token);
        } catch (error) {
          entries.delete(record.id);
          throw error;
        }
        emit(rt);
        return { ok: true, value: viewOf(rt) };
      } catch (error) {
        return failed(null, error, input?.token ? [input.token] : []);
      }
    },

    pickFile: (purpose) => deps.picker.pick(purpose),
    awsProfiles: () => deps.awsProfiles(),

    async savedKeys(id, provider) {
      const none: SavedKeys = { offers: [], sharedWith: [] };
      await loaded;
      const rt = entries.get(id);
      if (!rt || (!provider && !isCloud(rt))) return none;
      const keyOf = provider ? dnsKey(provider) : cloudKey;
      const mine = await keyOf(rt);
      const groups: { key: unknown; holders: Entry[] }[] = [];
      for (const other of [...entries.values()]) {
        const { target, accountId, accountLabel } = other.record;
        if (!provider && target !== rt.record.target) continue;
        // Would be refused: what is there can only be managed from its own account.
        if (!provider && rt.record.hasResources && !isRecordedAccount(rt.record, { accountId: accountId ?? "", accountLabel: accountLabel ?? "" })) continue;
        const key = await keyOf(other);
        if (!key || isDeepStrictEqual(key, mine)) continue;
        const group = groups.find((g) => isDeepStrictEqual(g.key, key));
        if (group) group.holders.push(other);
        else groups.push({ key, holders: [other] });
      }
      return {
        offers: groups.map(({ holders }) => ({
          from: holders[0]!.record.id, account: provider ? null : holders[0]!.record.accountLabel, usedBy: holders.map(nameOf),
        })),
        sharedWith: (await sharing(rt, keyOf)).map(nameOf),
      };
    },

    googleKey: (id) => run(id, async (rt) => {
      if (rt.record.target !== "gcp") throw refuse("These details are for another kind of deployment.", "Go back and connect again.");
      let privateKey = await googleKeyOf(rt);
      if (!privateKey) await store.setGoogleKey(id, privateKey = newGoogleKey());
      return publicGoogleKey(privateKey);
    }),

    connect: (id, credentials, remember, everywhere = false) => run(id, async (rt, submitted) => {
      if (credentials.target !== rt.record.target) throw refuse("These details are for another kind of deployment.", "Go back and connect again.");
      if (deps.edition === "server" && credentials.target === "aws" && credentials.kind === "profile") {
        throw refuse("Profiles only work in the app.", "Enter an access key instead.");
      }
      const outcome = credentials.target === "server"
        ? await connectServer(rt, credentials, submitted)
        : await connectCloud(rt, credentials, remember, everywhere, submitted);
      if (outcome.kind === "connected") {
        await connected(rt);
      }
      return outcome;
    }),

    connectSaved: (id, from, everywhere = false) => run(id, async (rt, submitted) => {
      const other = lender(from);
      const credentials = await cloudKey(other) as StoredCredentials | null;
      if (!credentials) throw keyGone();
      if (credentials.target !== rt.record.target) throw refuse("These details are for another kind of deployment.", "Go back and connect again.");
      submitted.push(...adapterOf(rt).secretsOf(credentials));
      const outcome = await acceptCloud(rt, credentials, (await store.secretsKind(from)) === "remembered", everywhere);
      await connected(rt);
      return outcome;
    }),

    /** Read-only, so it does not wait for (or block) the deployment's current operation. */
    async options(id, region) {
      let rt: Entry | null = null;
      try {
        await loaded;
        rt = entries.get(id) ?? null;
        if (!rt) throw refuse("This deployment is no longer in the list.", "Go back to the list and choose another one.");
        const value = await adapterOf(rt).options(await needCredentials(rt), (region ?? rt.record.settings.region) || undefined);
        rt.options = value;
        return { ok: true, value };
      } catch (error) {
        return failed(rt, error);
      }
    },

    saveSettings: (id, input) => run(id, async (rt, submitted) => {
      mayChange(rt, true);
      const { clientSecret, secretAnswers = {}, ...settings } = input;
      if (clientSecret) submitted.push(clientSecret);
      submitted.push(...Object.values(secretAnswers).filter(Boolean));
      const product = comingProduct(rt);
      const known = new Set(product.questions.map((q) => `${q.type === "password"} ${q.id}`));
      // An answer to another question than the product has, such as one from an earlier version, is not kept.
      settings.answers = Object.fromEntries(Object.entries(settings.answers).filter(([id]) => known.has(`false ${id}`)));
      if (!product.email) settings.email = null;
      Object.assign(settings, supported(settings, product));
      for (const id of ownSecrets(product)) known.add(`true ${id}`);
      const answers = Object.fromEntries(Object.entries(secretAnswers).filter(([id]) => known.has(`true ${id}`)));
      // That one is never typed: see joinData.
      if (settings.database?.kind === "shared") delete answers[DATABASE_PASSWORD];
      const missing = missingAnswers(product, { ...(await secretAnswersOf(rt)), ...answers });
      const fields = {
        ...Object.fromEntries(missing.map((id) => [answerField(id), "This needs an answer."])),
        ...deps.validateSettings(rt.record.target, input, product), ...fixedSettings(rt, settings), ...moveNeeds(rt, settings), ...(await workosNeeds(rt, input)),
        ...(await emailNeeds(rt, settings.email, answers[EMAIL_PASSWORD])), ...(await dataNeeds(rt, settings, answers)), ...sharedNeeds(rt, settings),
        ...backupNeeds(rt, settings),
      };
      if (Object.keys(fields).length > 0) {
        throw new InvalidSettings({ title: "Some settings need your attention.", hint: "Correct the marked fields, then save again." }, fields);
      }
      // A password for an account that is no longer used is not kept.
      const stored = await secretAnswersOf(rt);
      const unused = [
        ...(settings.email && needsPassword(settings.email) ? [] : [EMAIL_PASSWORD]), ...(databaseAccount(settings.database) || settings.database?.kind === "shared" ? [] : [DATABASE_PASSWORD]), ...(storageAccount(settings.storage) ? [] : [STORAGE_SECRET]),
      ];
      for (const id of unused) if (stored[id]) answers[id] = "";
      const secretKnown = clientSecret !== undefined || rt.secretAsked || !rt.record.hasResources ||
        rt.record.settings.signIn.kind === "builtin";
      if (rt.record.hasResources) {
        const secret = clientSecret ?? rt.pending?.clientSecret;
        rt.pending = {
          ...rt.pending, settings, ...(secretKnown ? { secretKnown } : {}), ...(secret === undefined ? {} : { clientSecret: secret }),
          ...(Object.keys(answers).length > 0 ? { answers: { ...rt.pending?.answers, ...answers } } : {}),
        };
      } else {
        rt.secretKnown = true;
        await save(rt, { settings });
        if (clientSecret !== undefined) await store.setClientSecret(id, clientSecret);
        if (Object.keys(answers).length > 0) await store.setAnswers(id, answers);
        await refreshSecretKinds(rt);
      }
      await afterEdit(rt);
      return viewOf(rt);
    }),

    detectDns: (domain) => deps.detectDns(domain),

    connectDns: (id, credentials, remember, everywhere = false) => run(id, async (rt, submitted) => {
      submitted.push(...dnsSecretsOf(credentials));
      return acceptDns(rt, credentials, remember, everywhere);
    }),

    connectDnsSaved: (id, provider, from, everywhere = false) => run(id, async (rt, submitted) => {
      const credentials = await dnsCredentials(lender(from), provider);
      if (!credentials) throw keyGone();
      submitted.push(...dnsSecretsOf(credentials));
      return acceptDns(rt, credentials, await store.remembersDns(from, provider), everywhere);
    }),

    /** As options(): read-only, whatever the deployment is doing. */
    async dnsZones(id, provider) {
      let rt: Entry | null = null;
      try {
        await loaded;
        rt = entries.get(id) ?? null;
        if (!rt) throw refuse("This deployment is no longer in the list.", "Go back to the list and choose another one.");
        const credentials = await dnsCredentials(rt, provider);
        if (!credentials) throw notConnected(provider);
        return { ok: true, value: await deps.dns[provider].zones({ credentials }) };
      } catch (error) {
        return failed(rt, error);
      }
    },

    plan: (id, anew = false) => start(id, async (rt) => {
      mayChange(rt, true);
      if (anew && (!isCloud(rt) || !rt.record.applied || rt.record.off)) throw refuse("There is no server to replace.", "This is for a server at a cloud provider that is set up and turned on.");
      await checkPlan(rt);
    }, (rt, signal) => planJob(rt, signal, anew)),

    apply: (id) => start(id, async (rt) => {
      if (rt.stage !== "review" || !rt.planned) throw refuse("There is nothing to carry out yet.", "Review the changes first.");
      notRemoving(rt);
      notTaken(rt, rt.record.server);
      // Here and not in the job, so that a refusal leaves the review as it is.
      await verifyAccount(rt);
    }, applyJob),

    discardPlan: (id) => run(id, async (rt) => {
      if (!canDiscard(rt)) throw refuse("There are no changes to leave.", "Continue with the current step.");
      await terraform.discard(store.folder(id));
      // Whatever was said about the client secret went with the edits.
      rt.pending = null;
      rt.secretAsked = false;
      // A place on another data server that was only looked at.
      if (rt.record.everApplied && !rt.record.restore) await leaveData(rt, rt.record.sharedData?.from);
      await restTemplates(rt);
      // Settling a deployment that is still finishing would follow it a second time.
      if (rt.stage === "ready" || rt.stage === "finishing") emit(rt);
      else settle(rt);
      return null;
    }),

    resume: (id) => run(id, async (rt) => {
      mayChange(rt);
      if (!rt.record.applied || rt.stage !== "failed") {
        throw refuse("There is nothing to check again.", rt.record.applied ? "Wait for the current step." : "Review and deploy first.");
      }
      startFollow(rt);
      return null;
    }),

    updateDns: (id) => run(id, async (rt) => {
      if (hasDnsLeft(rt.record)) {
        await clearDns(rt, rt.record.dnsRecords, true).catch((error: unknown) => {
          settle(rt);
          throw error;
        });
        await forgetEntry(rt);
        return null;
      }
      mayChange(rt);
      const old = oldRecords(rt.record);
      if (old.length > 0 && rt.follow === null) {
        await clearDns(rt, old, true).finally(() => emit(rt));
        return null;
      }
      if (!rt.record.applied || rt.record.ready || !["finishing", "failed"].includes(rt.stage)) {
        throw refuse("There is no address record to write right now.", "Check the plan and deploy to change it.");
      }
      await stopFollow(rt);
      startFollow(rt);
      return null;
    }),

    async openSite(id) {
      const rt = entries.get(id) ?? null;
      if (!rt?.record.applied) return keepProblem(rt, await failed(null, refuse("There is no site to open yet.", "Finish the deployment first.")));
      if (rt.record.off) return keepProblem(rt, await failed(null, refuse("This deployment is turned off.", "Turn it on first, then try again.")));
      return openOwn(rt, siteOrigin(rt));
    },

    async openSetupLink(id) {
      const rt = entries.get(id) ?? null;
      if (!rt?.setupUrl) return keepProblem(rt, await failed(null, refuse("There is no setup link yet.", "Wait until the server has started, or get a new link.")));
      return openOwn(rt, rt.setupUrl);
    },

    renewSetupLink: (id) => run(id, async (rt) => {
      mayChange(rt);
      if (!productOf(rt.record).ownerLink) throw refuse("This product has no setup link.", "Open the site and sign in.");
      if (!rt.record.applied || rt.record.restore || !["ready", "finishing", "failed"].includes(rt.stage)) {
        throw refuse("The server is not running yet.", "Finish the deployment first.");
      }
      if (isCloud(rt) && rt.record.sshCidr === "") {
        throw refuse("The app cannot reach the server: remote access is turned off.", `Choose "${ALLOW}", then ask for a new link again.`);
      }
      const wasFollowing = rt.follow !== null;
      await stopFollow(rt);
      try {
        const link = await finisher.setupLink(await sshTarget(rt), siteOf(rt), true)
          .catch(async (error: unknown) => { throw await withAddressHint(rt, error); });
        if (link === null) throw refuse("The server already has an owner.", "Open the site and sign in. No setup link is needed.");
        if (!takeSetupUrl(rt, link)) throw refuse("The server gave a link to another address.", "Check that the web address in the settings is the one you deployed.");
        rt.finishing = { ...(rt.finishing ?? finishingFor(rt, "done")), setupLinkReady: true };
      } finally {
        if (wasFollowing) startFollow(rt);
        else emit(rt);
      }
      return null;
    }, true),

    setSsh: (id, open) => run(id, async (rt) => {
      firewallAtRest(rt);
      rt.closes = false;
      if (!open && !rt.record.ready) throw refuse("Remote access is still needed to finish setting up the server.", "Turn it off once the site is up.");
      await atFirewall(rt, open ? wording("Allowing remote access from this computer") : "Turning off remote access", async (signal, changing) => {
        const sshCidr = open ? `${await finisher.publicIpv4()}/32` : "";
        await changeFirewall(rt, { sshCidr, webSelf: "" }, signal, async () => {
          changing();
          if (open) await save(rt, { sshCidr });
        });
        if (!open || rt.record.webSelf !== "") await save(rt, { sshCidr, webSelf: "" });
      });
      return null;
    }, true),

    setWebLimit: (id, on) => run(id, async (rt) => {
      firewallAtRest(rt);
      if (on) {
        if (rt.web === "bypassed") {
          watchWeb(rt);
          return null;
        }
        if (rt.stage !== "ready") throw refuse("The site has to be up first.", "Finish the deployment, then turn the limit on.");
        if (!isBehindProxy(rt.record.settings)) {
          throw refuse("The site does not go through Cloudflare's proxy.", "Let the app write the address record at Cloudflare, with the proxy on. Then try again.");
        }
        await restTemplates(rt);
        if (!rt.limitable) throw needsUpdate();
        await needCredentials(rt);
        await needClientSecret(rt, rt.record.settings);
        await wishLimit(rt, true);
        // Goes on once this request is over, without keeping the user waiting.
        watchWeb(rt, true);
        emit(rt);
        return null;
      }
      rt.watch?.abort.abort();
      // First, so that no later start of the app closes the firewall after all.
      await wishLimit(rt, false);
      emit(rt);
      if (isLimited(rt.record)) {
        await atFirewall(rt, "Letting everyone connect", async (signal, changing) => {
          await changeFirewall(rt, EVERYONE, signal, async () => {
            changing();
            // Until it is done, nobody knows what the firewall does.
            await save(rt, { webCheck: true });
          });
          await save(rt, EVERYONE);
        });
      }
      rt.web = null;
      emit(rt);
      return null;
    }, true),

    upgrade: (id) => start(id, async (rt) => {
      mayChange(rt, true);
      const source = await sourceFor(rt);
      if (!canUpgrade(rt.record, source.latest().commit)) throw refuse("There is no newer release to install.", "This deployment already runs the newest one the app knows.");
      await moveTo(rt, source.release());
    }, planJob),

    async lookForUpdate(id) {
      let rt: Entry | null = null;
      try {
        await loaded;
        rt = entries.get(id) ?? null;
        if (!rt) throw refuse("This deployment is no longer in the list.", "Go back to the list and choose another one.");
        mayChange(rt);
        const source = await sourceFor(rt);
        const before = source.latest().commit;
        await source.check();
        if (source.latest().commit !== before) for (const other of entries.values()) emit(other);
        const { commit } = source.latest();
        if (source.view().problem) return { ok: true, value: { checks: "unreadable", commit } };
        if (!canUpgrade(rt.record, commit)) return { ok: true, value: { checks: "current", commit } };
        return { ok: true, value: { checks: await source.checks(source.release()), commit } };
      } catch (error) {
        return failed(rt, error);
      }
    },

    async updateAfterChecks(id, commit, alone) {
      await loaded;
      const found = entries.get(id);
      const waits = (why: string | null): Result<{ state: "waits"; why: string | null }> => ({ ok: true, value: { state: "waits", why } });
      if (found && (found.busy || ["planning", "applying", "finishing", "removing"].includes(found.stage))) return { ok: true, value: { state: "later", why: null } };
      if (found?.stage === "review" && found.planned?.automatic && found.planned.release.commit === commit) return waits(null);
      let why: string | null = null;
      let decide: (state: "current" | "deploying" | "waits" | "failed") => void = () => undefined;
      const decided = new Promise<"current" | "deploying" | "waits" | "failed">((resolve) => { decide = resolve; });
      const started = await start(id, async (rt) => {
        mayChange(rt);
        const { record, pending } = rt;
        if (rt.stage === "review" && !rt.planned?.automatic) throw refuse("Another plan waits for a person.", "Deploy it or leave it. Then the next version can follow by itself.");
        // Whoever made them has not decided yet to deploy them.
        if (pending?.from !== undefined || pending?.older || hasEdits({ ...rt, pending: pending && { ...pending, release: undefined } })) {
          throw refuse("There are changes that nobody has deployed yet.", "Deploy them or leave them. Then the next version can follow by itself.");
        }
        // A new version can be what repairs a site that is down, but not a deployment that stopped half-way.
        if (!record.applied || record.restore || !["ready", "review", "failed"].includes(rt.stage)) throw refuse("This deployment is not finished.", "Finish it first. Then the next version can follow by itself.");
        const source = await sourceFor(rt);
        if (!canUpgrade(record, source.latest().commit)) throw refuse("There is no newer release to install.", "This deployment already runs the newest one the app knows.");
        const release = source.release();
        if (release.commit !== commit) throw refuse("There is a newer version by now.", "It follows once its own checks have passed.");
        if (alone !== null && record.environment === alone) {
          // What this server stored may not fit an older version, and there is no way back from that.
          if (await source.isAhead(release, record.releaseCommit) !== true) why = "The new version may lack something that the server runs now.";
          notTaken(rt, record.server);
          await verifyAccount(rt);
        } else why = "";
        await moveTo(rt, release);
      }, async (rt, signal) => {
        try {
          await planJob(rt, signal);
        } catch (error) {
          decide("failed");
          throw error;
        }
        // The plan was empty.
        if (!rt.planned || !rt.review) return decide("current");
        rt.planned.automatic = true;
        const { dns, workos, project, source } = rt.review;
        if (why === null && source) why = "The new version comes from another repository or branch.";
        if (why === null && (dns || workos || project)) why = "The update also changes something outside the server.";
        if (why === null && !rt.planned.changes.every((c) => isPlainUpdate(c) || (rt.planned!.closes && isFirewallOnly(c)))) why = "The update changes more than the product's own server.";
        if (why !== null) return decide("waits");
        decide("deploying");
        await applyJob(rt, signal);
      });
      if (!started.ok) return started;
      const state = await decided;
      if (state === "waits") return waits(why || null);
      if (state !== "failed") return { ok: true, value: { state, why: null } };
      const rt = entries.get(id);
      await rt?.job;
      return { ok: false, error: rt?.error ?? { title: "The plan could not be made.", hint: "Open the deployment and check the plan there." } };
    },

    promote: (id, from) => start(id, async (rt) => {
      mayChange(rt);
      const { record } = rt;
      const staging = entries.get(from);
      if (!staging || staging === rt || staging.record.product !== record.product || staging.record.environment !== "staging") {
        throw refuse("This is not a staging server of the same product any more.", "Go back to the list and check what each server is for.");
      }
      if (staging.record.move) throw refuse("The staging server is managed by the web Deployer now.", "Move this one there as well, then update it from there.");
      if (record.environment !== "production" || !record.applied || record.settings.image.kind !== "release") {
        throw refuse("This server can't be updated to what staging runs.", "That is for a production server that is set up and does not run an image of your own.");
      }
      const { applied, ready, settings, releaseCommit } = staging.record;
      if (!applied || !ready || settings.image.kind !== "release") throw refuse("The staging server is not ready.", "Finish what is going on there first, and check that its site works.");
      if (releaseCommit === record.releaseCommit) throw refuse("Both servers run the same version.", "There is nothing to update.");
      const release = await releaseOf(staging);
      const ahead = await sourceOf(record.product).isAhead(release, record.releaseCommit);
      if (ahead === null) throw refuse("The app could not compare the two versions.", "Check the internet connection and that the repository can still be read, then try again.");
      // What production stored may not fit an older version, and there is no way back from that.
      if (!ahead) throw refuse("Production has changes that staging does not have.", "Update the staging server first and try it there. Then update production to it.");
      // Production follows the version it gets: otherwise its next update could lead back to another branch.
      const own = staging.record.ownSource ? deps.openSource({ ...release, needsToken: release.token !== undefined, name: sourceName(record.product) }) : null;
      await moveTo(rt, release, record.ownSource || own ? { from: own } : {});
    }, planJob),

    switchSource: async (id, input, older = false) => {
      await loaded;
      const { record: found } = entries.get(id) ?? {};
      return found && !found.hasResources && found.dnsRecords.length === 0 ? chooseSource(id, input) : switchRunning(id, input, older);
    },

    setEnvironment: (id, environment) => run(id, async (rt) => {
      await save(rt, { environment });
      emit(rt);
      return null;
    }),

    turnOff: (id) => start(id, async (rt) => {
      notRemoving(rt);
      if (!canTurnOff(rt.record)) {
        throw isCloud(rt) ? refuse("This deployment can't be turned off.", "Finish setting it up first, or delete it.")
          : refuse("This is your own server.", "Turning the product off would not make it cost less.");
      }
      if (!["ready", "finishing", "failed", "off"].includes(rt.stage)) throw refuse("This deployment can't be turned off right now.", "Carry out or leave the reviewed changes first.");
      if (rt.record.off === "off") throw refuse("This deployment is turned off already.", "There is nothing to do.");
      notShared(rt);
      await needCredentials(rt);
      await verifyAccount(rt);
    }, (rt, signal) => turn(rt, "off", () => turnOffJob(rt, signal))),

    turnOn: (id) => start(id, async (rt) => {
      notRemoving(rt);
      if (!rt.record.off || rt.stage !== "off") throw refuse("This deployment is not turned off.", "There is nothing to turn on.");
      if (powerOf(rt).deletes.length > 0) await checkPlan(rt);
      await needCredentials(rt);
      await verifyAccount(rt);
    }, (rt, signal) => turn(rt, "on", () => turnOnJob(rt, signal))),

    destroy: (id, confirmDomain) => start(id, async (rt) => {
      if (!rt.record.hasResources) throw refuse("There is nothing to delete.", "Remove the deployment from the list instead.");
      mayDestroy(rt, confirmDomain);
      await needCredentials(rt);
      await verifyAccount(rt);
    }, destroyJob),

    backUp: (id, deleteDomain) => start(id, async (rt) => {
      mayChange(rt);
      if (rt.record.product === DEPLOYER.id) throw refuse("A Deployer can't be backed up from here.", "A copy of it would hold the keys to everything it manages.");
      if (rt.record.settings.database?.kind === "dynamodb") throw refuse("A deployment with DynamoDB can't be backed up from here.", "The app can't copy its tables, so they would be missing from the backup. Make a backup of them in the DynamoDB console instead.");
      if (!canBackUp(rt.record) || !(rt.stage === "ready" || (rt.stage === "failed" && isSound(rt)))) throw refuse("This deployment can't be backed up right now.", "Its site has to be up. Finish or leave what is going on first, then try again.");
      if (deleteDomain !== undefined) mayDestroy(rt, deleteDomain);
      await needCredentials(rt);
      await verifyAccount(rt);
      if (isCloud(rt)) await needClientSecret(rt, rt.record.settings);
    }, (rt, signal) => turn(rt, "backup", () => backUpJob(rt, signal, deleteDomain !== undefined))),

    async backups() {
      await loaded;
      return deps.backups.list().map(backupView);
    },

    saveBackup: (id) => withBackups(async () => {
      const file = backupFile(id);
      if (!file) throw noBackup();
      const path = await deps.placeForBackup(file.name);
      if (path) await pipeline(file.open(), createWriteStream(path, { mode: 0o600 })).catch((error: unknown) => { throw atDisk("The backup could not be saved there.", "Check that the disk has enough room and that you may write to this folder, then try again.", error); });
      return null;
    }),

    addBackup: () => withBackups(async () => {
      const path = await deps.chooseBackup();
      return path ? keepBackup(createReadStream(path)) : null;
    }),

    removeBackup: (id) => withBackups(async () => {
      const waiting = waitingFor(id);
      if (waiting) throw refuse("A deployment still needs this backup.", `${nameOf(waiting)} gets its data from it. Finish that deployment or remove it first.`);
      deps.backups.remove(id);
      return null;
    }),

    backupFile,
    takeBackup: (file) => withBackups(() => keepBackup(file)),

    forget: (id, abandon) => run(id, async (rt) => {
      if (rt.record.move) {
        if (rt.record.move.state !== "done") throw refuse("This deployment has not been accepted yet.", "Take it back, or wait until an owner accepts it.");
        // The server and what belongs to it at the provider are the other Deployer's now.
        await rt.saving;
        await forgetEntry(rt);
        return null;
      }
      if (rt.record.hasResources && !(abandon === true && canAbandon(rt))) {
        throw refuse("This deployment still has a server.", "Delete the server first; that also removes it from the list.");
      }
      const wasFollowing = rt.follow !== null;
      await stopFollow(rt);
      // A late save would bring the folder back.
      await rt.saving;
      try {
        await cleanup(rt);
        await leaveData(rt);
        await forgetEntry(rt);
      } catch (error) {
        if (wasFollowing) startFollow(rt);
        throw error;
      }
      return null;
    }, false, true),

    moveTo: (id, text) => run(id, async (rt, submitted) => {
      submitted.push(text.trim());
      if (deps.edition === "server") throw refuse("Only the app can move a deployment.", "Open the app that manages it.");
      if (rt.record.move) throw refuse("This deployment is moving already.", "Take it back first, then move it again.");
      const code = readCode(text);
      if (!code) throw refuse("This is not a move code.", 'Get one in the web Deployer under "Move a deployment here", and copy all of it.');
      submitted.push(code.secret.toString("base64url"));
      canMove(rt, new URL(code.origin).hostname);
      const { record } = rt;
      const move = { state: "sending" as const, to: code.origin, id: code.id, talk: talkKey(code) };
      // Before anything is locked: a code that has run out is the likeliest mistake.
      if ((await deps.askServer(move, "look")).state !== "open") {
        throw refuse("This code does not work any more.", "Each code works once, for a short time. Get a new one in the web Deployer.");
      }
      await restTemplates(rt);
      const { oidcClientSecret, answers, gitToken } = await store.secrets(id);
      const parcel: Parcel = {
        format: 1, record: { ...record, move: null, takeover: null }, files: await store.pack(id),
        secrets: { ...(oidcClientSecret ? { oidcClientSecret } : {}), ...(answers ? { answers } : {}), ...(gitToken ? { gitToken } : {}) },
      };
      const plain = JSON.stringify(parcel);
      if (Buffer.byteLength(plain) > PARCEL_LIMIT) throw refuse("The records of this deployment are too large to move.", "It stays here, and nothing was changed.");
      // From here on there may be two that have it, so this one lets go first.
      await save(rt, { move });
      settle(rt);
      let answer: MoveAnswer;
      try {
        answer = await deps.askServer(move, "send", sealFor(code, plain));
      } catch (error) {
        // It may have arrived all the same. What the server says now decides, and without an answer the lock stays.
        await lookAtMove(rt).catch(() => { throw error; });
        if (!rt.record.move) throw error;
        return null;
      }
      await answered(rt, answer);
      if (rt.record.move) return null;
      // The answer to this request says it already.
      rt.problem = null;
      emit(rt);
      throw refuse(answer.error?.title ?? "The web Deployer did not take the deployment.", `${answer.error?.hint ?? "Get a new code and try again."} It is still managed here.`);
    }, false, true),

    checkMove: (id) => run(id, async (rt) => {
      if (!rt.record.move) throw refuse("This deployment is not moving.", "It is managed here.");
      if (rt.record.move.state !== "done") await lookAtMove(rt);
      return null;
    }, true, true),

    takeBack: (id, anyway = false) => run(id, async (rt) => {
      const { move } = rt.record;
      if (!move) return null;
      if (move.state === "done") throw refuse("The web Deployer has accepted this deployment.", `It is managed at ${move.to} now.`);
      const wasSilent = rt.moveSilent;
      try {
        const answer = await deps.askServer(move, "cancel");
        if (answer.state === "unknown") throw refuse("The web Deployer does not know about this move.", `Look in the list at ${move.to}. Only if the deployment is not there, manage it here again.`);
        await answered(rt, answer);
      } catch (error) {
        if (anyway && wasSilent) {
          await letGo(rt);
          return null;
        }
        rt.moveSilent = true;
        emit(rt);
        throw error;
      }
      if (rt.record.move) throw refuse("It is too late to take this deployment back.", `It is managed at ${move.to} now.`);
      return null;
    }, true, true),

    replaceKey: (id) => run(id, async (rt) => {
      mayChange(rt);
      if (!rt.record.takeover?.keyDue) throw refuse("This server has its own key already.", "There is nothing to do.");
      if (rt.stage !== "ready" && !(rt.stage === "failed" && isSound(rt))) throw refuse("The key can't be replaced right now.", "Finish or leave what is going on first, then try again.");
      const cloud = isCloud(rt);
      const steps: [string, string][] = [
        ...(cloud ? [["open", "Letting the Deployer reach the server"] as [string, string]] : []),
        ["add", "Giving the server a new key"], ["drop", "Taking the old key off the server"],
        ...(cloud ? [["close", "Turning off remote access"] as [string, string]] : []),
      ];
      await withSteps(rt, steps, (signal, step) => swapKey(rt, signal, step));
      return null;
    }, true),

    async copyText(text) {
      deps.copyText(text);
    },
    openLink: (link) => deps.openExternal(LINKS[link]),
    async revealFolder(id) {
      await loaded;
      if (entries.has(id)) await deps.revealFolder(store.folder(id));
    },

    critical: () => [...entries.values()].some((rt) => rt.stage === "applying" || rt.stage === "removing" || rt.web === "changing"),

    async shutdown() {
      closing = true;
      deps.draftmesh.close();
      for (const { soon, poll } of entries.values()) for (const timer of [soon, poll]) if (timer) clearTimeout(timer);
      await Promise.all([...entries.values()].map(async (rt) => {
        rt.abort?.abort();
        rt.watch?.abort.abort();
        await Promise.all([stopFollow(rt), rt.job, rt.watch?.done]);
      }));
    },

    async checkArrival({ record }) {
      await loaded;
      checkArrival(record);
    },

    async receive({ record: given, files, secrets }, moveId) {
      await loaded;
      const { id } = given;
      let rt = entries.get(id);
      const arrived = rt?.record.takeover?.id === moveId;
      if (!rt || !arrived) {
        checkArrival(given);
        const record: DeploymentRecord = { ...given, move: null, takeover: { id: moveId, keyDue: true, retiring: null } };
        await store.unpack(record, files);
        rt = entryFor(record);
        entries.set(id, rt);
      }
      try {
        if (secrets.oidcClientSecret) await store.setClientSecret(id, secrets.oidcClientSecret);
        if (secrets.answers) await store.setAnswers(id, secrets.answers);
        if (secrets.gitToken) await store.setGitToken(id, secrets.gitToken);
      } catch (error) {
        if (!arrived) {
          entries.delete(id);
          await store.remove(id);
        }
        throw error;
      }
      await refreshSecretKinds(rt);
      settle(rt);
    },

    async received(moveId) {
      await loaded;
      return [...entries.values()].some(({ record }) => record.takeover?.id === moveId);
    },

    async idle(id) {
      await loaded;
      for (let rt = entries.get(id); rt && (rt.job || rt.follow); rt = entries.get(id)) await (rt.job ?? rt.follow?.done);
      for (let watch = entries.get(id)?.watch, last; watch && watch !== last; watch = entries.get(id)?.watch) {
        last = watch;
        await watch.done;
      }
    },
  };

  function sourceView(product: ProductId = DRAFTMESH.id): SourceView {
    return readable({ product, ...sourceOf(product).view() });
  }

  // --- Deleting --------------------------------------------------------------------

  function mayDestroy(rt: Entry, confirmDomain: string): void {
    if (confirmDomain !== viewOf(rt).settings.domain) throw refuse("The web address does not match.", "Type the deployment's web address exactly as shown.");
    const users = usersOf(rt).filter((u) => u.here).map((u) => u.name);
    if (users.length > 0) throw refuse("Other products keep their database on this data server.", `Delete ${users.join(" and ")} first.`);
  }

  async function destroyJob(rt: Entry, signal: AbortSignal): Promise<void> {
    const before = { stage: rt.stage, error: rt.error, progress: rt.progress };
    await stopFollow(rt);
    await terraform.discard(store.folder(rt.record.id));
    await restTemplates(rt).catch(() => undefined);
    Object.assign(rt, { stage: "removing", error: null, review: null, planned: null, progress: [], givenUp: false });
    emit(rt);
    const cloud = isCloud(rt);
    const markRemoving = async (): Promise<void> => {
      await save(rt, { removing: true, applied: false });
      Object.assign(rt, { pending: null, finishing: null, setupUrl: null });
    };
    try {
      if (cloud) {
        await ensureTools(() => undefined);
        const wake = rt.record.off ? adapterOf(rt).power?.beforeDelete : undefined;
        if (wake) {
          setSteps(rt, [["wake", "Starting the database, to keep a last snapshot of it"]], "wake");
          // One that is gone already must not stand in the way.
          await wake(await powerContext(rt, signal)).catch(() => signal.throwIfAborted());
        }
        const tfRun = await buildRun(rt, rt.record, await store.secrets(rt.record.id), false, signal);
        await withResourceSteps(rt, tfRun, [], (onEvent) => terraform.destroy(tfRun, onEvent, markRemoving));
      } else {
        setSteps(rt, [["stop", `Stopping ${productOf(rt.record).name} on the server`]], "stop");
        note(rt, `Signing in to ${rt.record.server?.host ?? "the server"}.`);
        await deps.onboarding.stopServer(await sshTarget(rt), productOf(rt.record), (await store.keyPair(rt.record.id)).publicKey, async () => {
          await markRemoving();
          note(rt, `Signed in. Stopping ${productOf(rt.record).name}. Its data stays on the server.`);
        });
      }
    } catch (error) {
      // There is nothing to go back to when all of it is gone.
      const vanished = cloud && error instanceof NothingFoundError;
      if (vanished) await markRemoving();
      rt.givenUp = vanished || !cloud;
      if (rt.record.removing) throw error;
      // Nothing was touched, so nothing has failed but this request.
      const result = await failed(rt, error);
      // The plan of a review is gone, and a follow has to be started again. After a backup, so does the product.
      if (before.stage === "review" || before.stage === "finishing" || before.stage === "applying") settle(rt);
      else Object.assign(rt, before);
      keepProblem(rt, result);
      return;
    }
    if (cloud) await cleanup(rt);
    await save(rt, {
      hasResources: false, removing: false, off: null, ready: false, everApplied: false, deployedDns: null, attemptedDns: null,
      installFailed: false, installDue: null, outputs: null, ...(cloud ? { sshCidr: "", hostKey: null, ...EVERYONE } : {}),
    });
    await clearDns(rt, rt.record.dnsRecords, false, signal);
    await leaveData(rt);
    await forgetEntry(rt);
  }

  // --- Backups ------------------------------------------------------------------------

  /** Opens remote access for this computer where that is needed. */
  async function reachServer(rt: Entry, signal: AbortSignal): Promise<void> {
    await restTemplates(rt);
    if (!isCloud(rt)) return;
    const sshCidr = `${await finisher.publicIpv4()}/32`;
    if (rt.record.sshCidr === sshCidr) return;
    note(rt, "Letting this computer reach the server.");
    await ensureTools(() => undefined);
    await changeFirewall(rt, { sshCidr, webSelf: "" }, signal, () => save(rt, { sshCidr }));
    await save(rt, { sshCidr, webSelf: "" });
  }

  function contentsOf({ record }: Entry): BackupContents {
    const { settings } = record;
    const product = productOf(record);
    return {
      format: 1, product: product.id, productName: product.name, domain: settings.domain, target: record.target, createdAt: deps.now().toISOString(),
      repository: record.repository, branch: record.branch, commit: settings.image.kind === "release" ? record.releaseCommit : null, settings, ...outsideOf(settings),
    };
  }

  /** Keeps a copy of the data, and shows how much has arrived on the step "copy". `ran`: the product runs, also after a failure. */
  async function copyData(rt: Entry, contents: BackupContents, keepStopped: boolean, signal: AbortSignal, ran: () => Promise<void>): Promise<Backup> {
    const product = productOf(rt.record);
    let running = false;
    try {
      const ssh = await sshTarget(rt);
      // Whatever happens from here on, such as a lost connection, the next follow() starts the product again.
      await save(rt, { ready: false, installFailed: true });
      note(rt, `${product.name} is stopped while its data is copied, so that the copy is whole.`);
      let shown = 0;
      return await deps.backups.add(async (out) => {
        const copied = await deps.copier.backUp({ ssh, product, contents, keepStopped, out, signal });
        running = copied.running;
        if (copied.problem) throw copied.problem;
        note(rt, "All of it has arrived. Checking the copy.");
      }, (bytes) => {
        const mb = Math.floor(bytes / MB);
        const step = rt.progress.find(({ id }) => id === "copy");
        if (!step || mb === shown) return;
        step.note = `${(shown = mb)} MB`;
        emitSoon(rt);
      });
    } finally {
      if (running) {
        await save(rt, { ready: true, installFailed: false });
        await ran();
      }
    }
  }

  async function backUpJob(rt: Entry, signal: AbortSignal, andDelete: boolean): Promise<void> {
    const closes = isCloud(rt) && rt.record.sshCidr === "";
    const steps: [string, string][] = [
      ["reach", "Reaching the server"], ["copy", "Copying the data"],
      ...(closes && !andDelete ? [["close", "Turning off remote access"] as [string, string]] : []),
    ];
    setSteps(rt, steps, "reach");
    await reachServer(rt, signal);
    setSteps(rt, steps, "copy");
    await copyData(rt, contentsOf(rt), andDelete, signal, async () => {
      if (!closes) return;
      if (!andDelete) setSteps(rt, steps, "close");
      // Not worth hiding how the copy went. What is still open shows on the page.
      await ensureTools(() => undefined).then(() => changeFirewall(rt, { sshCidr: "" }, signal)).then(() => save(rt, { sshCidr: "" })).catch(() => undefined);
    });
    if (!andDelete) return settle(rt);
    rt.turning = null;
    await destroyJob(rt, signal);
  }

  // --- Moving the data to another place ------------------------------------------------

  /**
   * Keeps a copy of all data and leaves the product stopped, so that nothing is added to what the plan may delete. Then makes the plan that the
   * user has seen once more, because opening remote access has replaced it. The id of the copy.
   */
  async function copyToMove(rt: Entry, moves: Moving, next: DeploymentSettings, planRun: TerraformRun, planned: PlannedChange[], signal: AbortSignal): Promise<string> {
    await stopFollow(rt);
    rt.watch?.abort.abort();
    Object.assign(rt, { watch: null, web: null, finishing: null, progress: [] });
    const product = productOf(rt.record);
    const database = moves.database && next.database?.kind === "own" ? next.database : null;
    const storage = moves.files && next.storage?.kind === "own" ? next.storage : null;
    const steps: [string, string][] = [
      ["reach", "Reaching the server"], ...(database || storage ? [["try", "Trying the new place"] as [string, string]] : []), ["copy", "Copying the data"], ["again", "Checking the plan once more"],
    ];
    rt.closes = isCloud(rt) && rt.record.sshCidr === "";
    setSteps(rt, steps, "reach");
    await ensureTools(() => undefined);
    await reachServer(rt, signal);
    if (database || storage) {
      setSteps(rt, steps, "try");
      const answers = await secretAnswersOf(rt);
      await deps.copier.tryPlaces({
        ssh: await sshTarget(rt), product, signal,
        database: database && { engine: database.engine, values: databaseValues(database, answers[DATABASE_PASSWORD]) }, storage: storage && storageValues(storage, answers[STORAGE_SECRET]),
      });
    }
    setSteps(rt, steps, "copy");
    const copy = await copyData(rt, { ...contentsOf(rt), moving: copyFor(moves, rt.record.settings) }, true, signal, async () => undefined);
    setSteps(rt, steps, "again");
    const tfRun = await signedIn(rt, { ...planRun, signal });
    const named = (changes: PlannedChange[]): string => changes.filter((c) => !isFirewallOnly(c)).map((c) => `${c.action} ${c.address}`).sort().join("\n");
    if (named(await terraform.plan(tfRun, noting(rt, tfRun))) !== named(planned)) {
      await terraform.discard(tfRun.folder);
      throw refuse("Something has changed since you looked at the plan, so the data has not moved.", `${sentence(product.name)} starts again as before. Check the plan once more, then deploy.`);
    }
    return copy.id;
  }

  /** Turns remote access off as it was before the move. A failure leaves it on, which shows on the page. */
  function closeAgain(rt: Entry): Promise<void> {
    const abort = new AbortController();
    Object.assign(rt, { busy: true, abort });
    rt.job = (async () => {
      await ensureTools(() => undefined);
      await changeFirewall(rt, { sshCidr: "" }, abort.signal);
      await save(rt, { sshCidr: "" });
    })().catch(() => undefined).finally(() => {
      Object.assign(rt, { busy: false, abort: null, job: null });
      if (rt.stage === "ready") watchWeb(rt);
      emit(rt);
    });
    return rt.job;
  }

  // Functions and not constants from here on: what stands below the returned object is never assigned.
  function waitingFor(id: string): Entry | undefined {
    return [...entries.values()].find(({ record }) => record.restore?.backup === id);
  }
  function backupView({ id, product, productName, domain, target, createdAt, bytes, repository, branch, settings: { database, storage } }: Backup): BackupView {
    const waiting = waitingFor(id);
    return {
      id, product, productName, domain, target, createdAt, bytes, repository, branch,
      without: [...(database?.kind === "own" ? ["database" as const] : []), ...(storage?.kind === "own" ? ["files" as const] : [])],
      neededBy: waiting ? nameOf(waiting) : null,
    };
  }

  function noBackup(): DeployError {
    return refuse("This backup is not here any more.", "Go back to the list of backups and choose another one.");
  }
  function atDisk(title: string, hint: string, error: unknown): unknown {
    return error instanceof DeployError ? error : new DeployError({ title, hint, ...(error instanceof Error ? { detail: error.message } : {}) });
  }

  function backupFile(id: string): ReturnType<Manager["backupFile"]> {
    const backup = deps.backups.get(id);
    // domain and createdAt are checked when a backup is read, so both are fit for the name of a file.
    return backup && { name: `${backup.domain}-${backup.createdAt.slice(0, 10)}.tar.gz`, bytes: backup.bytes, open: () => deps.backups.open(id) };
  }

  async function keepBackup(file: Readable): Promise<BackupView> {
    return backupView(await deps.backups.add((out) => pipeline(file, out)).catch((error: unknown) => { throw atDisk("The file could not be read.", "Check that it is still there, then choose it again.", error); }));
  }

  async function withBackups<T>(work: () => Promise<T>): Promise<Result<T>> {
    try {
      await loaded;
      return { ok: true, value: await work() };
    } catch (error) {
      return failed(null, error);
    }
  }

  // --- Turning off and on --------------------------------------------------------

  /** Without its data server, the products that have a database there would stop, and at DigitalOcean it would come back at another address. */
  function notShared(rt: Entry): void {
    const users = usersOf(rt).map(({ name }) => name);
    if (users.length > 0) throw refuse("Other products keep their database on this data server.", `It has to stay on for ${users.join(" and ")}.`);
  }

  function powerOf(rt: Entry): Power {
    const { power } = adapterOf(rt);
    if (!power) throw refuse("This server can't be turned off or on from here.", "It is yours to manage.");
    return power;
  }

  async function powerContext(rt: Entry, signal: AbortSignal): Promise<PowerContext> {
    const { record } = rt;
    return {
      credentials: await needCredentials(rt), record, keyPair: await providerKey(record), resources: await terraform.resources(store.folder(record.id)),
      wait: (ms) => deps.wait(ms, signal), note: (text) => note(rt, text),
    };
  }

  /** A failure leaves the deployment where its record says, which is always somewhere to go on from. */
  async function turn(rt: Entry, to: NonNullable<Entry["turning"]>, work: () => Promise<void>): Promise<void> {
    await stopFollow(rt);
    rt.watch?.abort.abort();
    if (rt.poll) clearTimeout(rt.poll);
    Object.assign(rt, { turning: to, stage: "applying", error: null, progress: [], finishing: null, setupUrl: null, watch: null, web: null, poll: null });
    try {
      await work();
    } catch (error) {
      // An apply that failed says what to do by itself.
      if (!rt.record.applied) throw error;
      const result = await failed(rt, error);
      await restTemplates(rt).catch(() => undefined);
      settle(rt);
      keepProblem(rt, result);
    } finally {
      rt.turning = null;
    }
  }

  async function turnOffJob(rt: Entry, signal: AbortSignal): Promise<void> {
    const power = powerOf(rt);
    const steps: [string, string][] = [
      ["check", "Checking your account"], ["stop", "Shutting down"],
      ...(power.deletes.length > 0 ? [["delete", "Deleting the server, and keeping its disk and address"] as [string, string]] : []),
    ];
    setSteps(rt, steps, "check");
    await restTemplates(rt);
    if (power.deletes.length > 0) await ensureTools(() => undefined);
    const ctx = await powerContext(rt, signal);
    signal.throwIfAborted();
    // Another product may have been deployed meanwhile.
    notShared(rt);
    await save(rt, { off: "partly", ready: false });
    setSteps(rt, steps, "stop");
    await power.off(ctx);
    if (power.deletes.length > 0) {
      setSteps(rt, steps, "delete");
      const tfRun = await buildRun(rt, rt.record, await store.secrets(rt.record.id), false, signal);
      await terraform.destroyOnly(tfRun, power.deletes, noting(rt, tfRun));
    }
    await save(rt, { off: "off" });
    settle(rt);
  }

  async function turnOnJob(rt: Entry, signal: AbortSignal): Promise<void> {
    const power = powerOf(rt);
    setSteps(rt, [["start", "Starting the server"]], "start");
    const ctx = await powerContext(rt, signal);
    if (power.deletes.length === 0) await save(rt, { off: "partly" });
    await power.on(ctx);
    if (power.deletes.length === 0) {
      await save(rt, { off: null, ready: false });
      return settle(rt);
    }
    await planJob(rt, signal);
    const { planned } = rt;
    // What the user has not agreed to yet waits for them, as any other plan.
    if (!planned || rt.pending || planned.dns || planned.workos || !planned.changes.every(({ action }) => action === "create" || action === "update")) return;
    await applyJob(rt, signal);
  }

  /** Amazon starts a stopped database again after a week, which then costs as before. Nobody asked for this look, so a failure waits for the next one. */
  function keepOff(rt: Entry, wait = LOOK_OFF_FIRST): void {
    if (rt.poll) clearTimeout(rt.poll);
    rt.poll = null;
    const look = adapterOf(rt).power?.keepOff;
    const isOff = (): boolean => !closing && entries.get(rt.record.id) === rt && rt.stage === "off" && rt.record.off === "off";
    if (closing || !look || rt.record.settings.database?.kind !== "managed") return;
    rt.poll = setTimeout(() => {
      if (!isOff()) return;
      if (rt.busy || rt.credentials === "missing") return keepOff(rt, LOOK_OFF);
      const abort = new AbortController();
      Object.assign(rt, { busy: true, abort });
      rt.job = (async () => {
        await verifyAccount(rt);
        await look(await powerContext(rt, abort.signal));
      })().catch(() => undefined).finally(() => {
        Object.assign(rt, { busy: false, abort: null, job: null });
        if (isOff()) keepOff(rt, LOOK_OFF);
      });
    }, wait);
    rt.poll.unref();
  }

  function firewallAtRest(rt: Entry): void {
    mayChange(rt);
    if (!isCloud(rt)) throw refuse("This server's firewall is yours to manage.", "The app does not change it.");
    if (!rt.record.applied || !["ready", "finishing", "failed"].includes(rt.stage)) {
      throw refuse("The firewall cannot be changed right now.", rt.stage === "review" ? "Carry out or leave the reviewed changes first." : "Finish the deployment first.");
    }
  }

  function atFirewall(rt: Entry, label: string, work: (signal: AbortSignal, changing: () => void) => Promise<void>): Promise<void> {
    return withSteps(rt, [["check", "Checking the firewall"], ["firewall", label]], (signal, step) => work(signal, () => step("firewall")));
  }

  /** Shows work on a running server as steps, and puts the deployment back where it was. */
  async function withSteps(rt: Entry, steps: [string, string][], work: (signal: AbortSignal, step: (id: string) => void) => Promise<void>): Promise<void> {
    await needCredentials(rt);
    await needClientSecret(rt, rt.record.settings);
    const wasFollowing = rt.follow !== null;
    await stopFollow(rt);
    const before = { stage: rt.stage, error: rt.error, progress: rt.progress };
    const abort = new AbortController();
    rt.abort = abort;
    let done = false;
    try {
      rt.stage = "applying";
      rt.error = null;
      rt.progress = [];
      setSteps(rt, steps, steps[0]![0]);
      if (isCloud(rt)) {
        note(rt, "Getting the deployment tool ready.");
        await ensureTools(() => undefined);
      }
      await work(abort.signal, (step) => setSteps(rt, steps, step));
      done = true;
    } finally {
      rt.abort = null;
      Object.assign(rt, before);
      if (wasFollowing || (done && !rt.record.ready)) startFollow(rt);
      else emit(rt);
    }
  }

  // --- A new key for a server that came from another Deployer -------------------

  /** Safe to repeat from wherever it stopped: `retiring` says which key has to go, and the folder which one is in use. */
  async function swapKey(rt: Entry, signal: AbortSignal, step: (id: string) => void): Promise<void> {
    const { id, target } = rt.record;
    const cloud = isCloud(rt);
    const withKey = (c: PlannedChange): boolean => isFirewallOnly(c) || (target === "gcp" && isMachine(c) && c.action === "update");
    if (cloud) {
      const sshCidr = `${await finisher.publicIpv4()}/32`;
      // Google's records may still wait for the new key, when it stopped there the last time.
      await changeFirewall(rt, { sshCidr, webSelf: "" }, signal, () => save(rt, { sshCidr }), rt.record.takeover!.retiring === null ? isFirewallOnly : withKey);
      await save(rt, { sshCidr, webSelf: "" });
    }
    step("add");
    const current = await store.keyPair(id);
    let { retiring } = rt.record.takeover!;
    if (retiring === null || retiring === current.publicKey) {
      const next = await store.nextKey(id);
      await deps.onboarding.addKey(await sshTarget(rt), next).catch(async (error: unknown) => { throw await withAddressHint(rt, error); });
      signal.throwIfAborted();
      retiring = current.publicKey;
      // DigitalOcean, AWS and Azure would make a new machine for another key. On Google Cloud it can change.
      const keeps = target === "digitalocean" || target === "aws" || target === "azure";
      await save(rt, { takeover: { ...rt.record.takeover!, retiring }, bootKey: keeps ? rt.record.bootKey ?? retiring : null });
      await store.useNextKey(id);
    }
    // Google's agent on the machine puts back whatever key the project's records name, so those come first.
    if (target === "gcp") await changeFirewall(rt, {}, signal, undefined, withKey);
    step("drop");
    await deps.onboarding.dropKey(await sshTarget(rt), retiring).catch(async (error: unknown) => { throw await withAddressHint(rt, error); });
    await save(rt, { takeover: { ...rt.record.takeover!, keyDue: false, retiring: null } });
    if (!cloud) return;
    step("close");
    await changeFirewall(rt, { sshCidr: "" }, signal);
    await save(rt, { sshCidr: "" });
  }

  // --- Moving to a Deployer server ---------------------------------------------
  // One Deployer at a time has a deployment. This one lets go of it before it sends anything, and takes it back only when the
  // server says that it does not have it, or when the user says that the server is gone.

  /** Throws when the deployment is not at rest, or can't live at that address. */
  function canMove(rt: Entry, host: string): void {
    mayChange(rt);
    const { record } = rt;
    if (record.settings.domain === host) throw refuse("This is the web Deployer itself.", "Its own server stays with this app, so that you can still repair it from here.");
    if (rt.stage !== "ready" || !record.applied || !record.ready) throw refuse("This deployment is not ready to move.", "Finish the deployment or the current step first.");
    if (rt.pending) throw refuse("This deployment has changes that are not deployed yet.", "Deploy them or leave them first.");
    if (oldRecords(record).length > 0) throw refuse("An address record of an old name is still there.", "Delete it first, then move the deployment.");
    if (record.webCheck || rt.web === "changing") throw refuse("The app is still changing who can connect to this server.", "Wait until that is done, then try again.");
  }

  /** It is managed here again. */
  async function letGo(rt: Entry): Promise<void> {
    if (rt.poll) clearTimeout(rt.poll);
    Object.assign(rt, { poll: null, moveSilent: false });
    await save(rt, { move: null });
    await refreshSecretKinds(rt);
    settle(rt);
  }

  /** Does what an answer of the server means. */
  async function answered(rt: Entry, { state, error }: MoveAnswer): Promise<void> {
    const move = rt.record.move!;
    rt.moveSilent = state === "unknown";
    if (state === "refused" || state === "canceled") {
      await letGo(rt);
      if (state === "refused") {
        rt.problem = { title: error?.title ?? "The web Deployer refused this deployment.", hint: `${error?.hint ?? "An owner there decided so."} It is managed here again.` };
      }
    } else if (state === "accepted") {
      await save(rt, { move: { ...move, state: "done", talk: "" } });
      await store.strip(rt.record.id);
      await refreshSecretKinds(rt);
    } else if (state === "waiting" && move.state !== "waiting") await save(rt, { move: { ...move, state: "waiting" } });
    emit(rt);
  }

  async function lookAtMove(rt: Entry): Promise<void> {
    const move = rt.record.move!;
    try {
      let answer = await deps.askServer(move, "look");
      // Nothing arrived. What is still on its way must not, once this app has the deployment again.
      if (answer.state === "open") answer = await deps.askServer(move, "cancel");
      await answered(rt, answer);
    } catch (error) {
      rt.moveSilent = true;
      emit(rt);
      throw error;
    }
  }

  function askLater(rt: Entry, wait = ASK_FIRST): void {
    if (rt.poll) clearTimeout(rt.poll);
    rt.poll = null;
    if (closing || !rt.record.move || rt.record.move.state === "done") return;
    rt.poll = setTimeout(() => {
      const next = (): void => {
        if (entries.get(rt.record.id) === rt) askLater(rt, Math.min(wait * 1.5, ASK_AT_MOST));
      };
      if (rt.busy || closing) return next();
      // Not through run(): nobody asked, so a failure only shows as "no answer".
      rt.busy = true;
      rt.job = lookAtMove(rt).catch(() => undefined).finally(() => {
        Object.assign(rt, { busy: false, job: null });
        next();
      });
    }, wait);
    rt.poll.unref();
  }

  function checkArrival(record: DeploymentRecord): void {
    if (deps.edition !== "server") throw refuse("Only a Deployer server can take a deployment over.", "Move it to one.");
    const { id, settings: { domain }, server, outputs, target } = record;
    for (const { record: other } of entries.values()) {
      const same = other.id === id || (other.hasResources && (other.settings.domain === domain || (server !== null && sameHost(other.server, server)) || other.outputs?.publicIp === outputs?.publicIp));
      if (same) throw refuse(`This Deployer already has a deployment for ${other.settings.domain || domain}.`, "Two of them would work against each other. Remove one of them first.");
    }
    if (Object.keys(deps.validateSettings(target, record.settings, productOf(record))).length > 0) {
      throw refuse("The settings of this deployment are not valid here.", "Open its settings in the app, correct them and deploy. Then move it again.");
    }
  }

  /** Removes what prepare() registered outside Terraform. Best effort. */
  async function cleanup(rt: Entry): Promise<void> {
    try {
      const credentials = isCloud(rt) ? await credentialsOf(rt) : null;
      if (credentials) await adapterOf(rt).cleanup({ credentials, record: rt.record, keyPair: await providerKey(rt.record) });
    } catch {
      // An unused public key left in the account does no harm.
    }
  }

  async function openOwn(rt: Entry, link: string): Promise<Result<null>> {
    clearProblem(rt);
    try {
      const url = new URL(link);
      if (url.protocol !== "https:" || url.origin !== siteOrigin(rt)) throw refuse("This link does not belong to your site.", "Get a new link, then try again.");
      await deps.openExternal(url.href);
      return { ok: true, value: null };
    } catch (error) {
      return keepProblem(rt, await failed(rt, error));
    }
  }
}
