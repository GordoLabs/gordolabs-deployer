// The key of a Deployer server, and what is known about it: whether it is the one that the records here were encrypted
// with, and whether an owner has a copy of it somewhere else.
import { timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writeAtomic } from "../engine/files";
import type { Result } from "../shared/contract";
import type { SecretBox } from "../shared/internal";
import { createBox, readKey } from "./box";
import { ConfigProblem, type WebConfig } from "./config";

const WORD = "This is the key.";
/** Each of these is only there once a server has run with a key. */
const RECORDS = ["key-check.json", "meta.db", "deployments", "moves"];

export interface ServerKey {
  box: SecretBox;
  /** Kept outside the data folder, by somebody who sees to copies of it. */
  apart: boolean;
  /** An owner has shown that they have a copy. */
  copied(): boolean;
  copy(): Result<{ key: string }>;
  confirm(typed: string): Result<null>;
}

interface Check {
  /** WORD, encrypted with the key. */
  sealed: string;
  copiedAt: string | null;
}

/** null also for a file that is damaged: the key itself may well be right. */
function readCheck(path: string): Check | null {
  try {
    const { sealed, copiedAt } = JSON.parse(readFileSync(path, "utf8")) as Partial<Check>;
    return typeof sealed === "string" ? { sealed, copiedAt: typeof copiedAt === "string" ? copiedAt : null } : null;
  } catch {
    return null;
  }
}

const opens = (box: SecretBox, { sealed }: Check): boolean => {
  try {
    return box.decrypt(Buffer.from(sealed, "base64")) === WORD;
  } catch {
    return false;
  }
};

/** Refuses a key that the records here were not encrypted with, and to make a new one beside them, unless `config.newKey` says so. */
export function openKey(config: Pick<WebConfig, "data" | "keyFile" | "newKey">, now: () => number): ServerKey {
  const path = config.keyFile ?? join(config.data, "secret.key");
  const checkPath = join(config.data, "key-check.json");
  const wayBack = "Put back the key file that this server had before, from your backup or an owner's recovery copy. Only if it is lost for good, "
    + "set DRAFTMESH_DEPLOYER_NEW_KEY to true: the server then starts with another key, and what is encrypted here stays unreadable.";
  if (config.keyFile === null && !config.newKey && !existsSync(path) && RECORDS.some((name) => existsSync(join(config.data, name)))) {
    throw new ConfigProblem(`The key file ${path} is missing, and the records in this folder are encrypted with it. ${wayBack}`);
  }
  const key = readKey(path, config.keyFile === null);
  const box = createBox(key);
  let check = readCheck(checkPath);
  if (check && !opens(box, check)) {
    if (!config.newKey) throw new ConfigProblem(`The key in ${path} is not the one that the records of this server are encrypted with. ${wayBack}`);
    check = null;
  }
  const save = (copiedAt: string | null): void => {
    check = { sealed: box.encrypt(WORD).toString("base64"), copiedAt };
    writeAtomic(checkPath, JSON.stringify(check));
  };
  if (!check) save(null);

  const apart = config.keyFile !== null;
  const notHere: Result<never> = {
    ok: false, error: { title: "The key of this server is kept somewhere else.", hint: "Whoever set this server up chose where. Make the copy there." },
  };
  return {
    box, apart,
    copied: () => check?.copiedAt != null,
    copy: () => (apart ? notHere : { ok: true, value: { key: key.toString("base64") } }),
    confirm(typed) {
      if (apart) return notHere;
      const given = Buffer.from(typed.replace(/\s/g, ""), "base64");
      if (given.length !== key.length || !timingSafeEqual(given, key)) {
        return {
          ok: false, error: { title: "This is not the key of this server.", hint: "Copy it again, save it, and paste what you saved." },
          fields: { key: "This is not the key. Check that you copied all of it." },
        };
      }
      save(new Date(now()).toISOString());
      return { ok: true, value: null };
    },
  };
}
