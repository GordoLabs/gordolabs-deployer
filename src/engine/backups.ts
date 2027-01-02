// The backups that the Deployer keeps: one file with the data, and one beside it that says what it is. On a Deployer server the
// data is encrypted, each with a key of its own that lies encrypted in the second file. In the app it is the .tar.gz as it is:
// somebody who copies the folder to another computer can then still use it.
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { pipeline as chain, PassThrough, Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { parseSettings } from "../main/ipc";
import { DATABASE_ENGINES, TARGET_IDS, type DatabaseEngine, type DeploymentSettings, type FieldErrors, type ProductInfo, type TargetId } from "../shared/contract";
import { DATA_SERVER_DISK_GB, databaseAccount, ENGINES, hasDataServer, MANAGED_DATABASE, MANAGED_STORAGE, storageAccount } from "../shared/data-services";
import { databaseProblem, filesProblem, isSamePlace, type Moving } from "../shared/moves";
import { DeployError, type Backup, type BackupContents, type Backups, type SecretBox } from "../shared/internal";
import { rename, writeAtomic } from "./files";
import { parseRepository } from "./source";

const ID = /^[a-f0-9-]{36}$/;
const CIPHER = "aes-256-gcm";
/** The disk also holds the records of every deployment, so a backup never takes the last of it. */
const LEAVE_FREE = 512 * 1024 ** 2;
const LOOK_EVERY = 64 * 1024 ** 2;
const HEADER_LIMIT = 1024 ** 2;

interface Entry extends Backup {
  /** On a Deployer server. */
  sealed?: { key: string; iv: string; tag: string };
}

/** What of a deployment is not in its data folder, and has to be copied from where it is. What is the user's own stays there. Tables in DynamoDB can't be copied: canBackUp() is false for them. */
export const outsideOf = ({ database, storage }: DeploymentSettings): Pick<BackupContents, "database" | "files"> => ({
  database: database === null || database.kind === "own" || database.kind === "dynamodb" ? null : database.kind === "managed" ? "postgres" : database.engine,
  files: storage?.kind === "managed",
});

const damaged = (detail: string): DeployError => new DeployError({
  title: "This is not a whole backup.", hint: "The file is damaged, or it is not a backup that a Deployer made. Nothing was kept.", detail,
});
const full = (): DeployError => new DeployError({
  title: "There is not enough room for the backup.", hint: "Free some space on the disk that the Deployer keeps its records on, then try again.",
});

function readContents(json: string): BackupContents {
  const bad = (what: string): never => { throw damaged(what); };
  const line = (v: unknown, what: string, pattern = /^[^\u0000-\u001f\u007f]{1,300}$/): string => (typeof v === "string" && pattern.test(v) ? v : bad(what));
  try {
    const given = JSON.parse(json) as Record<string, unknown>;
    if (given.format !== 1) bad("format");
    const { clientSecret: _secret, secretAnswers: _answers, ...settings } = parseSettings(given.settings);
    const repository = line(given.repository, "repository");
    if (parseRepository(repository) !== repository) bad("repository");
    const contents: BackupContents = {
      format: 1, product: line(given.product, "product", /^[a-z][a-z0-9-]{0,29}$/), productName: line(given.productName, "name", /^[^\u0000-\u001f\u007f]{1,40}$/),
      domain: line(given.domain, "domain", /^[A-Za-z0-9.-]{1,253}$/), target: TARGET_IDS.find((id) => id === given.target) ?? bad("target"),
      createdAt: line(given.createdAt, "created", /^\d{4}-\d\d-\d\dT[\d:.]+Z$/), repository, branch: line(given.branch, "branch", /^[A-Za-z0-9_][A-Za-z0-9_./-]{0,250}$/),
      commit: given.commit === null ? null : line(given.commit, "commit", /^([0-9a-f]{40}|[0-9a-f]{64})$/), settings,
      database: given.database === null ? null : DATABASE_ENGINES.find((engine) => engine === given.database) ?? bad("database"), files: given.files === true,
    };
    const { database, files } = outsideOf(settings);
    if (given.moving !== undefined) {
      const moving = given.moving as Record<string, unknown>;
      contents.moving = { database: moving.database === null ? null : DATABASE_ENGINES.find((engine) => engine === moving.database) ?? bad("moving"), files: moving.files === true };
    }
    if (database !== contents.database || files !== contents.files || settings.database?.kind === "dynamodb") bad("places");
    return contents;
  } catch (error) {
    throw error instanceof DeployError ? error : damaged("backup.json");
  }
}

const placeNeeded = (engine: DatabaseEngine): string => `The backup has a copy of a ${ENGINES[engine].name} database. Choose a place for it that the app sets up.`;

/** What a copy for a move has besides. */
export const copyFor = ({ database, files }: Moving, now: DeploymentSettings): NonNullable<BackupContents["moving"]> =>
  ({ database: !database ? null : now.database === null || !("engine" in now.database) ? "postgres" : now.database.engine, files });

/**
 * A move that did not finish goes on from its copy: to where it was going, back to where the data was, or to another place that the app makes.
 * Another one of the user's own was never looked at, and what is in it would be lost.
 */
export function strays({ settings: before, moving }: BackupContents, about: ProductInfo, going: Moving, now: DeploymentSettings, next: DeploymentSettings): FieldErrors {
  const fits = <T extends DeploymentSettings["database"] | DeploymentSettings["storage"]>(moves: boolean, copied: boolean, from: T, to: T, chosen: T, account: (place: T) => string, problem: string | null): string | null => {
    const known = [from, to].some((place) => isSamePlace(place, chosen) && account(place) === account(chosen));
    if (!moves) return isSamePlace(to, chosen) ? null : "Another move has not finished yet. Finish that first.";
    if (chosen?.kind === "own" && !known) return "Choose the place from before, the one you moved to, or one that the app makes. After that, you can move it again.";
    return known ? null : copied ? problem : "The copy of the move does not have this part.";
  };
  const database = fits(going.database, moving?.database != null, before.database, now.database, next.database, (p) => (p?.kind === "own" ? `${databaseAccount(p)} ${p.name}` : ""), databaseProblem(about, before.database, next.database));
  const storage = fits(going.files, moving?.files === true, before.storage, now.storage, next.storage, (p) => (p?.kind === "own" ? `${storageAccount(p)} ${p.bucket}` : ""), filesProblem(about, before.storage, next.storage));
  return { ...(database ? { database } : {}), ...(storage ? { storage } : {}) };
}

/** What of these settings has no place for the data in the backup. */
export function misfits({ database: engine, files, settings: before }: BackupContents, { database, storage }: DeploymentSettings): FieldErrors {
  const kindOf = (place: { kind: string } | null): string => (place === null ? "here" : place.kind === "own" ? "own" : "app");
  const here = (what: string): string => `The data in the backup was on the server, so the ${what} here too.`;
  return {
    ...(engine !== null
      ? (kindOf(database) === "app" && outsideOf({ ...before, database }).database === engine ? {} : { database: placeNeeded(engine) })
      : kindOf(database) === kindOf(before.database) && (database === null || database.kind !== "own" || (before.database?.kind === "own" && before.database.engine === database.engine)) ? {}
        : { database: before.database === null ? here("database has to be") : "The backup has no copy of the database, because it was one of your own. Choose that one again." }),
    ...(kindOf(storage) === kindOf(before.storage) ? {}
      : { storage: files ? "The backup has a copy of the files from a storage that the app made. Choose that again." : before.storage === null ? here("files have to be") : "The backup has no copy of the files, because they were in a storage of your own. Choose that one again." }),
  };
}

/**
 * The settings that a deployment with this data starts with. `keepsPlace`: what the provider knows by name, such as the region and the sizes, stays;
 * `shares`: the data server it was on still has room. Throws DeployError where the data has no place.
 */
export function startFrom({ database: engine, files, settings: before, target: from }: BackupContents, target: TargetId, name: string, shares: boolean): DeploymentSettings {
  const settings: DeploymentSettings = { ...before, name, ...(target === from ? {} : { region: "", zone: "", size: "", project: null, dnsZone: "" }) };
  if (files && MANAGED_STORAGE[target] === null) {
    throw new DeployError({ title: "The files in this backup have no place there.", hint: "They come from a storage that the app made at a provider. Deploy to one where it can make one again, such as the one they come from." });
  }
  if (engine !== null) {
    if (!hasDataServer(target)) throw new DeployError({ title: "The database in this backup has no place there.", hint: "It was not on the server of the product, and the app can't make one beside your own server. Deploy to a cloud provider instead." });
    const keeps = target === from && (before.database?.kind !== "shared" || shares);
    if (!keeps) settings.database = before.database?.kind === "managed" && MANAGED_DATABASE[target] !== null ? { kind: "managed", size: "" } : { kind: "machine", engine, size: "", diskGb: DATA_SERVER_DISK_GB };
  }
  return settings;
}

/** Reads all of a backup, so that a copy that ended early or changed on the way is noticed. */
export async function inspect(file: Readable): Promise<BackupContents> {
  let pending: Buffer = Buffer.alloc(0);
  let skip = 0;
  let header: string | null = null;
  let first = -1;
  let zeros = 0;
  const seen = new Set<string>();
  const feed = (chunk: Buffer): void => {
    pending = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk;
    for (;;) {
      if (skip > 0) {
        const n = Math.min(skip, pending.length);
        skip -= n;
        pending = pending.subarray(n);
        if (skip > 0) return;
      }
      if (first >= 0) {
        if (pending.length < first) return;
        header = pending.toString("utf8", 0, first);
        skip = Math.ceil(first / 512) * 512;
        first = -1;
        continue;
      }
      if (pending.length < 512) return;
      const block = pending.subarray(0, 512);
      pending = pending.subarray(512);
      if (block.every((byte) => byte === 0)) {
        zeros += 1;
        continue;
      }
      if (zeros > 0 || block.toString("latin1", 257, 262) !== "ustar") throw damaged("archive");
      const name = block.toString("utf8", 0, 100).replace(/\0.*$/s, "");
      // Sizes from 8 GB are written as a number and not as text.
      const size = block[124]! & 0x80 ? Number(block.readBigUInt64BE(128)) : parseInt(block.toString("latin1", 124, 136).replace(/\0.*$/s, "").trim() || "0", 8);
      if (!Number.isSafeInteger(size) || size < 0) throw damaged("archive");
      if (header === null) {
        if (name !== "backup.json" || size === 0 || size > HEADER_LIMIT) throw damaged("no backup.json");
        first = size;
        continue;
      }
      seen.add(name.split("/")[0]!);
      skip = Math.ceil(size / 512) * 512;
    }
  };
  try {
    await pipeline(file, createGunzip(), async (chunks: AsyncIterable<Buffer>) => { for await (const chunk of chunks) feed(chunk); });
  } catch (error) {
    throw error instanceof DeployError ? error : damaged(error instanceof Error ? error.message : "");
  }
  if (header === null || zeros < 2) throw damaged("it ends early");
  const contents = readContents(header);
  for (const [name, needed] of [["data", true], ["database.dump", (contents.database ?? contents.moving?.database ?? null) !== null], ["files", contents.files || (contents.moving?.files === true && contents.settings.storage !== null)]] as const) {
    if (needed && !seen.has(name)) throw damaged(`no ${name}`);
  }
  return contents;
}

/** `box`: encrypts the data. null keeps it as it is. */
export function createBackups({ dir, box, freeBytes = (path) => { const { bavail, bsize } = statfsSync(path); return bavail * bsize; } }: { dir: string; box: SecretBox | null; freeBytes?: (dir: string) => number }): Backups {
  const entries = new Map<string, Entry>();
  const pathOf = (id: string): string => join(dir, `${id}.backup`);
  const notePath = (id: string): string => join(dir, `${id}.json`);
  if (existsSync(dir)) {
    for (const name of readdirSync(dir)) {
      const id = name.replace(/\.json$/, "");
      if (!name.endsWith(".json") || !ID.test(id) || !existsSync(pathOf(id))) continue;
      try { entries.set(id, JSON.parse(readFileSync(join(dir, name), "utf8")) as Entry); } catch { /* One that can't be read must not hide the others. */ }
    }
    // The app was closed while one was being made.
    for (const name of readdirSync(dir)) if (name.endsWith(".partial")) rmSync(join(dir, name), { force: true });
  }
  const found = (id: string): Entry => {
    const entry = entries.get(id);
    if (!entry) throw new DeployError({ title: "This backup is not here any more.", hint: "Go back to the list of backups and choose another one." });
    return entry;
  };
  const viewOf = ({ sealed: _sealed, ...backup }: Entry): Backup => backup;
  function read(path: string, sealed: Entry["sealed"]): Readable {
    const file = createReadStream(path);
    if (!sealed) return file;
    if (!box) throw new DeployError({ title: "This backup can't be opened here.", hint: "It was encrypted by another Deployer." });
    const decipher = createDecipheriv(CIPHER, Buffer.from(box.decrypt(Buffer.from(sealed.key, "base64")), "base64"), Buffer.from(sealed.iv, "base64"));
    decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
    // A failure shows at the end that is read.
    return chain(file, decipher, () => undefined);
  }

  return {
    list: () => [...entries.values()].map(viewOf).sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
    get: (id) => { const entry = entries.get(id); return entry ? viewOf(entry) : null; },

    async add(fill, onBytes) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const id = randomUUID();
      const partial = `${pathOf(id)}.partial`;
      const key = randomBytes(32);
      const iv = randomBytes(12);
      const cipher = box ? createCipheriv(CIPHER, key, iv) : null;
      let bytes = 0;
      let looked = -Infinity;
      const count = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          if (bytes - looked >= LOOK_EVERY) {
            looked = bytes;
            if (freeBytes(dir) < LEAVE_FREE) return done(full());
          }
          bytes += chunk.length;
          onBytes?.(bytes);
          done(null, chunk);
        },
      });
      const out = new PassThrough();
      const file = createWriteStream(partial, { flags: "wx", mode: 0o600, flush: true });
      const written = cipher ? pipeline(out, count, cipher, file) : pipeline(out, count, file);
      try {
        const filling = fill(out);
        // Whichever fails first takes the other with it. When it was the disk, that is the reason to tell.
        filling.catch((error: Error) => out.destroy(error));
        const [disk, filled] = await Promise.allSettled([written, filling]);
        if (disk.status === "rejected" && ((disk.reason as NodeJS.ErrnoException).code === "ENOSPC" || (disk.reason instanceof DeployError && filled.status === "rejected"))) throw disk.reason instanceof DeployError ? disk.reason : full();
        if (filled.status === "rejected") throw filled.reason;
        if (disk.status === "rejected") throw disk.reason;
        const sealed = cipher && box ? { key: box.encrypt(key.toString("base64")).toString("base64"), iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64") } : undefined;
        const contents = await inspect(read(partial, sealed));
        const entry: Entry = { ...contents, id, bytes, ...(sealed ? { sealed } : {}) };
        rename(partial, pathOf(id));
        writeAtomic(notePath(id), `${JSON.stringify(entry, null, 2)}\n`);
        entries.set(id, entry);
        return viewOf(entry);
      } catch (error) {
        file.destroy();
        for (const path of [partial, pathOf(id)]) rmSync(path, { force: true });
        throw error;
      }
    },

    open: (id) => read(pathOf(id), found(id).sealed),

    remove(id) {
      found(id);
      rmSync(pathOf(id), { force: true });
      rmSync(notePath(id), { force: true });
      entries.delete(id);
    },
  };
}
