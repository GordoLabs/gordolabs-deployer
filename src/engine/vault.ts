// On a Deployer server, what a deployment's folder holds that opens or describes a server is encrypted with the
// server's key: the Terraform state, a plan that waits, and the SSH key. Terraform reads plain files, so they are
// there while it runs, and only then. The app leaves them as they are: they are on somebody's own computer.
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { DeployError, type SecretBox } from "../shared/internal";
import { writeAtomic } from "./files";

export const SEALED = ".sealed";
const PLAN = "plan.bin";
const KEY = join("ssh", "id_ed25519");

export interface Vault {
  /** Runs `work` with the plain files in place. */
  within<T>(folder: string, work: () => Promise<T>): Promise<T>;
  /** Encrypts what is plain, unless something runs there: after a crash, or from before this existed. */
  tidy(folder: string): void;
  /** One file, whichever way it is there; null when it is not. */
  read(path: string): string | null;
  write(path: string, text: string): void;
}

const lost = (cause: unknown): DeployError => new DeployError({
  title: "The records of this deployment can't be read.",
  hint: "They are encrypted, and the Deployer's key is not the one they were encrypted with. Put the key file back that this server had before, then try again. Nothing was changed.",
}, { cause });

/** Leaves everything as it is. */
export const openVault: Vault = {
  within: (_folder, work) => work(),
  tidy: () => undefined,
  read: (path) => (existsSync(path) ? readFileSync(path, "utf8") : null),
  write: (path, text) => writeAtomic(path, text),
};

export function createVault(box: SecretBox): Vault {
  const users = new Map<string, number>();
  const encrypt = (data: Buffer): Buffer => box.encrypt(data.toString("base64"));
  const decrypt = (path: string): Buffer => {
    try {
      return Buffer.from(box.decrypt(readFileSync(path)), "base64");
    } catch (cause) {
      throw lost(cause);
    }
  };

  /** The paths of the secret files, without SEALED. */
  function secrets(folder: string): string[] {
    const state = join(folder, "state");
    const names = existsSync(state) ? readdirSync(state).filter((name) => name.includes(".tfstate") && !name.endsWith(".tmp")) : [];
    const paths = [...names.map((name) => join(state, name)), ...[PLAN, `${PLAN}${SEALED}`, KEY, `${KEY}${SEALED}`].map((name) => join(folder, name))];
    return [...new Set(paths.filter((path) => existsSync(path)).map((path) => (path.endsWith(SEALED) ? path.slice(0, -SEALED.length) : path)))];
  }

  /** A plain file is always the newer one: it is only there because something was at work. */
  function open(folder: string): void {
    for (const path of secrets(folder)) if (!existsSync(path)) writeAtomic(path, decrypt(path + SEALED));
  }

  function close(folder: string): void {
    for (const path of secrets(folder)) {
      if (existsSync(path)) {
        writeAtomic(path + SEALED, encrypt(readFileSync(path)));
        rmSync(path, { force: true });
      } else if (path === join(folder, PLAN)) rmSync(path + SEALED, { force: true });
    }
  }

  return {
    async within(folder, work) {
      if (!users.has(folder)) open(folder);
      users.set(folder, (users.get(folder) ?? 0) + 1);
      try {
        return await work();
      } finally {
        const left = users.get(folder)! - 1;
        if (left > 0) users.set(folder, left);
        else {
          users.delete(folder);
          // The plain files are still right, and tidy() comes back to them. What was done must not look undone.
          try { close(folder); } catch { /* A full disk, most likely. */ }
        }
      }
    },
    tidy(folder) {
      if (!users.has(folder)) close(folder);
    },
    read(path) {
      if (existsSync(path)) return readFileSync(path, "utf8");
      return existsSync(path + SEALED) ? decrypt(path + SEALED).toString("utf8") : null;
    },
    write(path, text) {
      const inUse = users.has(dirname(dirname(path)));
      writeAtomic(path + SEALED, encrypt(Buffer.from(text)));
      if (inUse) writeAtomic(path, text);
      else rmSync(path, { force: true });
    },
  };
}
