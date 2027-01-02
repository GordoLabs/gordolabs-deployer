import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { SettingsInput } from "../shared/contract";
import {
  DeployError,
  type DeploymentFiles, type DeploymentRecord, type DeploymentSecrets, type DeploymentStore, type KeyPair, type SecretBox,
} from "../shared/internal";
import { RELEASE_BRANCH, RELEASE_REPOSITORY } from "../shared/release";
import { rename, writeAtomic } from "./files";
import { rescueState } from "./rescue-state";
import { generatePrivateKey, publicKeyLine } from "./ssh-key";
import { openVault, SEALED, type Vault } from "./vault";

/** Not carried into a deployment's frozen copy: someone's settings, state, provider downloads. */
const SKIP = /^\.terraform|\.tfstate|^terraform\.tfvars(\.json)?$|\.auto\.tfvars|(^|_)override\.tf(\.json)?$/;
const ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

const cannotRemember = (): DeployError => new DeployError({
  title: "This computer cannot store your sign-in details safely.",
  hint: "Turn off the option to remember them, and connect again. You will be asked for them the next time you open the app.",
});

/** Copies contents only: the packaged app's files may be read-only, and the copy must not be. */
function copyTree(from: string, to: string): void {
  mkdirSync(to, { recursive: true, mode: 0o700 });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (SKIP.test(entry.name)) continue;
    const source = join(from, entry.name);
    if (entry.isDirectory()) copyTree(source, join(to, entry.name));
    else if (entry.isFile()) writeFileSync(join(to, entry.name), readFileSync(source), { mode: 0o600 });
  }
}

/**
 * Deployments as folders under `root`. File work is synchronous on purpose: the files are small, and
 * no two calls can then interleave between a read and its write.
 */
export function createStore(opts: { root: string; templatesDir: string; locksDir: string; box: SecretBox; vault?: Vault }): DeploymentStore {
  const { root, templatesDir, locksDir, box, vault = openVault } = opts;
  const session = new Map<string, DeploymentSecrets>();

  function folder(id: string): string {
    if (!ID.test(id)) throw new Error("Invalid deployment id");
    return join(root, id);
  }

  /** Finishes or undoes a template swap that a crash cut short. */
  function recoverTemplates(id: string): void {
    const templates = join(folder(id), "templates");
    if (!existsSync(templates) && existsSync(`${templates}.old`)) rename(`${templates}.old`, templates);
  }

  function installTemplates(record: DeploymentRecord): void {
    const templates = join(folder(record.id), "templates");
    const next = `${templates}.new`;
    const old = `${templates}.old`;
    rmSync(next, { recursive: true, force: true });
    copyTree(templatesDir, next);
    const lock = join(locksDir, `${record.target}.terraform.lock.hcl`);
    if (existsSync(lock)) {
      writeFileSync(join(next, record.target, ".terraform.lock.hcl"), readFileSync(lock), { mode: 0o600 });
    }
    rmSync(old, { recursive: true, force: true });
    if (existsSync(templates)) rename(templates, old);
    rename(next, templates);
    rmSync(old, { recursive: true, force: true });
  }

  function hasVariable(id: string, name: string): boolean {
    const path = join(folder(id), "templates", read(id)?.target ?? "", "variables.tf");
    return existsSync(path) && readFileSync(path, "utf8").includes(`variable "${name}" {`);
  }

  const KEPT = "templates.from-";

  /** Copied, not moved: at no moment may a crash leave the new files without the old ones. */
  function keepTemplates({ id, releaseCommit }: DeploymentRecord): void {
    const kept = join(folder(id), `${KEPT}${releaseCommit}`);
    if (existsSync(kept)) return;
    const partial = join(folder(id), "templates.partial");
    rmSync(partial, { recursive: true, force: true });
    // Provider downloads come back by themselves; the lock file stays with its files.
    cpSync(join(folder(id), "templates"), partial, { recursive: true, filter: (path) => basename(path) !== ".terraform" });
    rename(partial, kept);
  }

  function read(id: string): DeploymentRecord | null {
    const path = join(folder(id), "record.json");
    if (!existsSync(path)) return null;
    const saved = JSON.parse(readFileSync(path, "utf8")) as DeploymentRecord;
    if (saved?.version !== 1 || saved.id !== id) throw new Error("Unreadable deployment record");
    recoverTemplates(id);
    // Records from before these fields existed.
    return {
      ...saved,
      product: saved.product ?? "draftmesh",
      environment: saved.environment ?? null,
      usage: saved.usage ?? null,
      definition: saved.definition ?? null,
      repository: saved.repository ?? RELEASE_REPOSITORY,
      branch: saved.branch ?? RELEASE_BRANCH,
      ownSource: saved.ownSource ?? false,
      privateRepository: saved.privateRepository ?? false,
      accountId: saved.accountId ?? null,
      everApplied: saved.everApplied ?? saved.applied,
      deployedDns: saved.deployedDns ?? null,
      attemptedDns: saved.attemptedDns ?? null,
      dnsRecords: saved.dnsRecords ?? [],
      dnsReplaces: saved.dnsReplaces ?? null,
      dnsProxyAgreed: saved.dnsProxyAgreed ?? false,
      settings: {
        ...saved.settings,
        project: saved.settings.project ?? null,
        dnsHost: saved.settings.dnsHost ?? null,
        // A server from before keeps its open firewall until the user says otherwise.
        onlyCloudflare: saved.settings.onlyCloudflare ?? !saved.hasResources,
        allowedNetworks: saved.settings.allowedNetworks ?? [],
        answers: saved.settings.answers ?? {},
        email: saved.settings.email ?? null,
        database: saved.settings.database ?? null,
        storage: saved.settings.storage ?? null,
      },
      webLimit: saved.webLimit ?? [],
      share: saved.share ?? null,
      sharedData: saved.sharedData ?? null,
      webSelf: saved.webSelf ?? "",
      webCheck: saved.webCheck ?? false,
      removing: saved.removing ?? false,
      off: saved.off ?? null,
      restore: saved.restore ?? null,
      installFailed: saved.installFailed ?? false,
      installDue: saved.installDue ?? null,
      move: saved.move ?? null,
      takeover: saved.takeover ?? null,
      bootKey: saved.bootKey ?? null,
    };
  }

  const sealedPath = (id: string): string => join(folder(id), "secrets.bin");

  /** Remembered secrets; empty when there are none or this computer can no longer decrypt them. */
  function unseal(id: string): DeploymentSecrets {
    try {
      if (!existsSync(sealedPath(id)) || !box.available()) return {};
      return JSON.parse(box.decrypt(readFileSync(sealedPath(id)))) as DeploymentSecrets;
    } catch {
      return {};
    }
  }

  function seal(id: string, secrets: DeploymentSecrets): void {
    if (Object.values(secrets).every((value) => value === undefined)) {
      rmSync(sealedPath(id), { force: true });
      return;
    }
    mkdirSync(folder(id), { recursive: true, mode: 0o700 });
    writeAtomic(sealedPath(id), box.encrypt(JSON.stringify(secrets)));
  }

  /** Kept for good where that is safe, and for this session otherwise. "" clears it. */
  function setText(id: string, key: "oidcClientSecret" | "gitToken" | "googleKey", secret: string): void {
    folder(id);
    const { [key]: _old, ...others } = session.get(id) ?? {};
    const { [key]: _stored, ...kept } = unseal(id);
    const canSeal = box.available();
    if (canSeal || existsSync(sealedPath(id))) seal(id, secret && canSeal ? { ...kept, [key]: secret } : kept);
    session.set(id, secret && !canSeal ? { ...others, [key]: secret } : others);
  }

  const dropPlan = (dir: string): void => {
    for (const name of ["plan.bin", `plan.bin${SEALED}`]) rmSync(join(dir, name), { force: true });
  };

  function keyAt(dir: string, name: string): KeyPair {
    const privateKeyPath = join(dir, "ssh", name);
    if (vault.read(privateKeyPath) === null) {
      mkdirSync(dirname(privateKeyPath), { recursive: true, mode: 0o700 });
      vault.write(privateKeyPath, generatePrivateKey());
    }
    const privateKey = vault.read(privateKeyPath)!;
    return { privateKey, publicKey: publicKeyLine(privateKey), privateKeyPath };
  }
  const KEY = "id_ed25519";
  const NEXT = "next_ed25519";

  /** The files of a configuration, without what Terraform and the app add to it. */
  function filesIn(dir: string, under = ""): Record<string, string> {
    const files: Record<string, string> = {};
    for (const entry of readdirSync(join(dir, under), { withFileTypes: true })) {
      const path = under ? `${under}/${entry.name}` : entry.name;
      if (SKIP.test(entry.name) && entry.name !== ".terraform.lock.hcl") continue;
      if (entry.isDirectory()) Object.assign(files, filesIn(dir, path));
      else if (entry.isFile()) files[path] = readFileSync(join(dir, path), "utf8");
    }
    return files;
  }

  return {
    folder,

    async list() {
      if (!existsSync(root)) return [];
      const records: DeploymentRecord[] = [];
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() || !ID.test(entry.name)) continue;
        try {
          const record = read(entry.name);
          if (record) records.push(record);
        } catch {
          // One damaged folder must not hide the others.
        }
      }
      return records.sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1));
    },

    async get(id) {
      return read(id);
    },

    async save(record) {
      const dir = folder(record.id);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      chmodSync(dir, 0o700);
      // Another Deployer has the rest of it: see strip().
      if (record.move?.state !== "done") {
        mkdirSync(join(dir, "state"), { recursive: true, mode: 0o700 });
        recoverTemplates(record.id);
        if (!existsSync(join(dir, "templates"))) installTemplates(record);
      }
      // Settings may arrive as the renderer's SettingsInput, which has secrets beside the fields.
      const { clientSecret: _secret, secretAnswers: _answers, ...settings } = record.settings as SettingsInput;
      writeAtomic(join(dir, "record.json"), `${JSON.stringify({ ...record, settings }, null, 2)}\n`);
    },

    async remove(id) {
      const dir = folder(id);
      session.delete(id);
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },

    async refreshTemplates(id) {
      const record = read(id);
      if (!record) throw new Error("No such deployment");
      rescueState(folder(id));
      if (record.hasResources) keepTemplates(record);
      installTemplates(record);
      // A plan made from the old templates must not be applied.
      dropPlan(folder(id));
    },

    async settleTemplates(id) {
      const record = read(id);
      if (!record) return;
      const templates = join(folder(id), "templates");
      for (const name of readdirSync(folder(id)).filter((n) => n.startsWith(KEPT))) {
        const kept = join(folder(id), name);
        if (name !== `${KEPT}${record.releaseCommit}`) {
          rmSync(kept, { recursive: true, force: true });
          continue;
        }
        rescueState(folder(id));
        rmSync(`${templates}.old`, { recursive: true, force: true });
        rename(templates, `${templates}.old`);
        rename(kept, templates);
        rmSync(`${templates}.old`, { recursive: true, force: true });
        dropPlan(folder(id));
      }
    },

    canLimitWeb: async (id) => hasVariable(id, "web_allowed_cidrs"),
    canTagProject: async (id) => hasVariable(id, "project") && read(id)?.target === "aws",

    async secrets(id) {
      const [kept, current] = [unseal(id), session.get(id)];
      return { ...kept, ...current, ...(kept.answers || current?.answers ? { answers: { ...kept.answers, ...current?.answers } } : {}), ...(kept.dns || current?.dns ? { dns: { ...kept.dns, ...current?.dns } } : {}) };
    },

    async secretsKind(id) {
      if (session.get(id)?.credentials) return "session";
      return unseal(id).credentials ? "remembered" : "missing";
    },

    async setCredentials(id, credentials, remember) {
      folder(id);
      const { credentials: _old, ...others } = session.get(id) ?? {};
      if (remember) {
        if (!box.available()) throw cannotRemember();
        seal(id, { ...unseal(id), credentials });
        session.set(id, others);
        return;
      }
      if (existsSync(sealedPath(id))) {
        const { credentials: _remembered, ...kept } = unseal(id);
        seal(id, kept);
      }
      session.set(id, { ...others, credentials });
    },

    async setClientSecret(id, secret) {
      setText(id, "oidcClientSecret", secret);
    },

    async setAnswers(id, answers) {
      folder(id);
      const added = ({ answers: old, ...others }: DeploymentSecrets, next: Record<string, string>): DeploymentSecrets => {
        const all = Object.entries({ ...old, ...next }).filter(([, answer]) => answer !== "");
        return all.length > 0 ? { ...others, answers: Object.fromEntries(all) } : others;
      };
      const cleared = Object.fromEntries(Object.keys(answers).map((question) => [question, ""]));
      const canSeal = box.available();
      if (canSeal || existsSync(sealedPath(id))) seal(id, added(unseal(id), canSeal ? answers : cleared));
      session.set(id, added(session.get(id) ?? {}, canSeal ? cleared : answers));
    },

    async setGitToken(id, token) {
      setText(id, "gitToken", token);
    },

    async setGoogleKey(id, privateKey) {
      setText(id, "googleKey", privateKey);
    },

    async setDnsCredentials(id, credentials, remember) {
      folder(id);
      if (remember && !box.available()) throw cannotRemember();
      const { provider } = credentials;
      const without = ({ dns, ...others }: DeploymentSecrets): DeploymentSecrets => {
        const { [provider]: _old, ...rest } = dns ?? {};
        return Object.keys(rest).length > 0 ? { ...others, dns: rest } : others;
      };
      const added = (secrets: DeploymentSecrets): DeploymentSecrets => ({ ...secrets, dns: { ...secrets.dns, [provider]: credentials } });
      const [kept, current] = [without(unseal(id)), without(session.get(id) ?? {})];
      if (remember || existsSync(sealedPath(id))) seal(id, remember ? added(kept) : kept);
      session.set(id, remember ? current : added(current));
    },

    async remembersDns(id, provider) {
      return !session.get(id)?.dns?.[provider] && unseal(id).dns?.[provider] !== undefined;
    },

    keyPair: async (id) => keyAt(folder(id), KEY),
    nextKey: async (id) => keyAt(folder(id), NEXT),

    async useNextKey(id) {
      const ssh = join(folder(id), "ssh");
      const next = vault.read(join(ssh, NEXT));
      if (next === null) throw new Error("There is no next key");
      // Written before the other copy goes: at no moment is there none.
      vault.write(join(ssh, KEY), next);
      for (const name of [NEXT, `${NEXT}${SEALED}`]) rmSync(join(ssh, name), { force: true });
    },

    async pack(id) {
      const record = read(id);
      if (!record) throw new Error("No such deployment");
      rescueState(folder(id));
      const state = vault.read(join(folder(id), "state", "terraform.tfstate"));
      if (state === null) throw new Error("There is no Terraform state");
      const all = Object.entries(filesIn(join(folder(id), "templates")));
      return {
        templates: Object.fromEntries(all.filter(([path]) => path.startsWith(`${record.target}/`) || path.startsWith("modules/"))),
        state, privateKey: keyAt(folder(id), KEY).privateKey,
      };
    },

    async unpack(record, { templates, state, privateKey }: DeploymentFiles) {
      const dir = folder(record.id);
      if (existsSync(dir)) throw new Error("There is such a deployment already");
      // Not a name that list() takes for a deployment.
      const partial = join(root, `.arriving-${record.id}`);
      rmSync(partial, { recursive: true, force: true });
      try {
        for (const name of ["", "state", "ssh"]) mkdirSync(join(partial, name), { recursive: true, mode: 0o700 });
        for (const [path, text] of Object.entries(templates)) {
          if (path.split("/").some((part) => part === "" || part === "." || part === "..") || /[\\:\0]/.test(path)) throw new Error("Invalid path");
          const file = join(partial, "templates", path);
          mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
          writeFileSync(file, text, { mode: 0o600 });
        }
        vault.write(join(partial, "state", "terraform.tfstate"), state);
        vault.write(join(partial, "ssh", KEY), privateKey);
        writeAtomic(join(partial, "record.json"), `${JSON.stringify(record, null, 2)}\n`);
        rename(partial, dir);
      } catch (error) {
        rmSync(partial, { recursive: true, force: true });
        throw error;
      }
    },

    async strip(id) {
      const dir = folder(id);
      session.delete(id);
      for (const name of readdirSync(dir)) if (name !== "record.json") await rm(join(dir, name), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}
