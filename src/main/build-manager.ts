// The manager with everything real behind it. The two editions differ only in what Host holds: the
// Electron app (main.ts) and the server (../web/main.ts).
import { existsSync, readdirSync } from "node:fs";
import { resolve4, resolveNs } from "node:dns/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createDnsProviders } from "../dns";
import { fetchCloudflareRanges } from "../dns/cloudflare-ranges";
import { detectDns } from "../dns/detect";
import { createDraftmesh, type DraftmeshOptions } from "../draftmesh";
import { createBackups } from "../engine/backups";
import { createSource } from "../engine/source";
import { createShelf } from "../engine/shelf";
import { createStore } from "../engine/store";
import { createTerraform } from "../engine/terraform";
import { createVault, openVault } from "../engine/vault";
import { createAskServer } from "../move/client";
import type { SecretBox } from "../shared/internal";
import { DEPLOYER_BRANCH, DEPLOYER_REPOSITORY, RELEASE_BRANCH, RELEASE_COMMIT, RELEASE_REPOSITORY } from "../shared/release";
import { createWorkosSetup } from "../signin/workos";
import { createSsh } from "../ssh/client";
import { createCopier } from "../ssh/copier";
import { createFinisher } from "../ssh/finisher";
import { createOnboarding } from "../ssh/onboarding";
import { createTargets, extraEnv, validateSettings } from "../targets";
import { createManager, type Manager, type ManagerDeps } from "./manager";

const LOOK_FOR_UPDATES_MS = 60 * 60_000;
/** An update that does not work is undone within minutes, and the version before can't read what this one encrypts. */
const TIDY_AFTER_MS = 10 * 60_000;

export interface Host extends Pick<
  ManagerDeps,
  "edition" | "version" | "platform" | "awsProfiles" | "picker" | "placeForBackup" | "chooseBackup" | "openExternal" | "copyText" | "revealFolder" | "onChange" | "onRemoved"
> {
  /** The folder for deployments, tools and settings. */
  data: string;
  templatesDir: string;
  locksDir: string;
  box: SecretBox;
  /** For downloads and GitHub: Electron's honours the proxy settings of the computer. */
  fetchFn: typeof fetch;
  /** On a server: who asks, and where a browser comes back to after the sign-in to a DraftMesh. */
  draftmesh?: Pick<DraftmeshOptions, "person" | "callback">;
  /** Where DraftMesh comes from until an admin says otherwise. The public repository when left out. */
  source?: { repository: string; branch: string };
}

export function buildManager(host: Host): Manager {
  const { data, templatesDir, locksDir, box, fetchFn, source, draftmesh = { person: () => "app", callback: null }, ...own } = host;
  const standard = { repository: RELEASE_REPOSITORY, branch: RELEASE_BRANCH };
  const deployer = { repository: DEPLOYER_REPOSITORY, branch: DEPLOYER_BRANCH };
  const now = (): Date => new Date();
  const isStandard = !source || (source.repository === standard.repository && source.branch === standard.branch);
  const root = join(data, "deployments");
  const vault = host.edition === "server" ? createVault(box) : openVault;
  const manager = createManager({
    ...own,
    store: createStore({ root, templatesDir, locksDir, box, vault }),
    source: createSource({
      path: join(data, "source.json"), box, fetchFn, now, standard,
      // The commit in the bundle is one of the public DraftMesh repository.
      defaults: isStandard ? { ...standard, commit: RELEASE_COMMIT } : { ...source, commit: "" },
    }),
    deployerSource: createSource({
      path: join(data, "deployer-source.json"), box, fetchFn, now, standard: deployer, defaults: { ...deployer, commit: "" }, name: "Deployer",
    }),
    openSource: ({ needsToken, name, ...start }) => createSource({
      path: null, box, fetchFn, now, standard: null, defaults: { ...start, needsToken }, added: start.definition !== undefined, name,
      settings: '"Change the repository or branch" on the page of the server',
    }),
    shelf: createShelf({ dir: join(data, "products"), box, fetchFn, now }),
    terraform: createTerraform({ toolsDir: join(data, "tools"), fetchFn, vault }),
    targets: createTargets(),
    dns: createDnsProviders(),
    workos: createWorkosSetup(),
    detectDns: (domain) => detectDns(resolveNs, domain),
    onboarding: createOnboarding(),
    finisher: createFinisher({ ssh: createSsh() }),
    copier: createCopier(createSsh()),
    backups: createBackups({ dir: join(data, "backups"), box: host.edition === "server" ? box : null }),
    validateSettings,
    extraEnv,
    resolve4,
    cloudflareRanges: () => fetchCloudflareRanges(),
    askServer: createAskServer(fetchFn),
    draftmesh: createDraftmesh({ ...draftmesh, data, box, fetchFn, now: Date.now, openExternal: host.openExternal }),
    canRemember: box.available,
    now,
    wait: (ms, signal) => delay(ms, undefined, { signal }),
  });
  const look = async (): Promise<void> => {
    // One after the other: each product is one or two requests to its GitHub.
    for (const { id } of await manager.products()) await manager.checkSource(id).catch(() => undefined);
  };
  void look();
  setTimeout(() => {
    for (const name of existsSync(root) ? readdirSync(root) : []) {
      try { vault.tidy(join(root, name)); } catch { /* It stays readable, and the next start tries again. */ }
    }
  }, TIDY_AFTER_MS).unref();
  setInterval(() => void look(), LOOK_FOR_UPDATES_MS).unref();
  return manager;
}
