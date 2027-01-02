import { execFileSync } from "node:child_process";
import { createReadStream, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { gunzipSync, gzipSync } from "node:zlib";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createBackups, inspect } from "../../src/engine/backups";
import type { BackupContents } from "../../src/shared/internal";
import { createBox } from "../../src/web/box";
import { input } from "../main/fakes";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "backups-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const contents = (over: Partial<BackupContents> = {}): BackupContents => ({
  format: 1, product: "tracker", productName: "Tracker", domain: "docs.example.com", target: "digitalocean", createdAt: "2026-01-02T03:04:05.000Z",
  repository: "https://github.com/example-org/tracker", branch: "main", commit: "a".repeat(40), settings: input(), database: null, files: false, ...over,
});
/** As the script on a server makes it. */
function archive(header: unknown = contents(), extra: string[] = []): Buffer {
  const from = mkdtempSync(join(dir, "made-"));
  writeFileSync(join(from, "backup.json"), typeof header === "string" ? header : JSON.stringify(header));
  for (const name of ["data", "files"]) mkdirSync(join(from, name));
  writeFileSync(join(from, "data", "a-document"), "A SECRET DOCUMENT ".repeat(20_000));
  // A name that needs a second entry in the archive.
  writeFileSync(join(from, "data", "n".repeat(150)), "x");
  writeFileSync(join(from, "database.dump"), "dump");
  return execFileSync("tar", ["-cz", "-C", from, "backup.json", ...extra, "data"], { maxBuffer: 1e8 });
}
const add = (backups: ReturnType<typeof createBackups>, bytes: Buffer) => backups.add((out) => pipeline(Readable.from([bytes]), out));
const box = () => createBox(Buffer.alloc(32, 7));

it.each([["as it is in the app", null], ["encrypted on a server", box()]] as const)("keeps a backup %s, and has it after a restart", async (_where, key) => {
  const place = join(dir, "kept");
  const bytes = archive();
  let counted = 0;
  const made = await createBackups({ dir: place, box: key }).add((out) => pipeline(Readable.from([bytes]), out), (n) => { counted = n; });
  expect(made).toEqual({ ...contents(), settings: expect.objectContaining({ domain: "docs.example.com" }), id: made.id, bytes: bytes.length });
  expect(counted).toBe(bytes.length);
  const again = createBackups({ dir: place, box: key });
  expect(again.list()).toEqual([made]);
  expect((await buffer(again.open(made.id))).equals(bytes)).toBe(true);
  const onDisk = readFileSync(join(place, `${made.id}.backup`));
  expect(onDisk.equals(bytes)).toBe(key === null);
  if (process.platform !== "win32") expect(statSync(join(place, `${made.id}.backup`)).mode & 0o777).toBe(0o600);
  again.remove(made.id);
  expect(readdirSync(place)).toEqual([]);
  expect(() => again.open(made.id)).toThrow("not here any more");
});

it("keeps what a move copied besides, and takes no copy without it", async () => {
  const moving = { database: "postgres" as const, files: false };
  const backups = createBackups({ dir: join(dir, "kept"), box: null });
  expect(await add(backups, archive(contents({ moving }), ["database.dump"]))).toMatchObject({ database: null, moving });
  await expect(add(backups, archive(contents({ moving })))).rejects.toThrow();
  await expect(add(backups, archive(contents({ moving: { database: "oracle", files: false } as never }), ["database.dump"]))).rejects.toThrow();
});

it("takes no backup without the tables that its deployment had in DynamoDB", async () => {
  const backups = createBackups({ dir: join(dir, "kept"), box: null });
  await expect(add(backups, archive(contents({ target: "aws", settings: input({ database: { kind: "dynamodb" } }) })))).rejects.toThrow("not a whole backup");
});

it("notices when an encrypted backup was changed", async () => {
  const place = join(dir, "kept");
  const backups = createBackups({ dir: place, box: box() });
  const { id } = await add(backups, archive());
  const path = join(place, `${id}.backup`);
  const bytes = readFileSync(path);
  bytes[bytes.length - 1]! ^= 1;
  writeFileSync(path, bytes);
  await expect(buffer(backups.open(id))).rejects.toThrow();
});

const cut = (bytes: Buffer): Buffer => gzipSync(gunzipSync(bytes).subarray(0, 20_480));
it.each<[string, () => Buffer]>([
  ["that ends early", () => archive().subarray(0, 900)],
  ["whose archive ends early", () => cut(archive())],
  ["that is something else", () => Buffer.from("PK not an archive")],
  ["of another format", () => archive({ ...contents(), format: 2 })],
  ["without a readable beginning", () => archive("{")],
  ["that lacks the database it speaks of", () => archive({ ...contents(), settings: input({ database: { kind: "managed", size: "s" } }), database: "postgres" })],
  ["whose settings and contents differ", () => archive({ ...contents(), database: "postgres" }, ["database.dump"])],
  ["with an address that is none", () => archive({ ...contents(), domain: "../../etc" })],
  ["with a repository that is none", () => archive({ ...contents(), repository: "file:///etc" })],
])("keeps nothing of a file %s", async (_what, make) => {
  const place = join(dir, "kept");
  const backups = createBackups({ dir: place, box: null });
  await expect(add(backups, make())).rejects.toThrow("This is not a whole backup.");
  expect(readdirSync(place)).toEqual([]);
  expect(backups.list()).toEqual([]);
});

it("reads what is beside the data", async () => {
  const settings = input({ database: { kind: "machine", engine: "mysql", size: "s", diskGb: 20 }, storage: { kind: "managed" } });
  const bytes = archive({ ...contents(), settings, database: "mysql", files: true }, ["database.dump", "files"]);
  expect(await inspect(Readable.from([bytes]))).toMatchObject({ database: "mysql", files: true });
  // Cut into pieces that end anywhere.
  expect(await inspect(Readable.from(Array.from({ length: Math.ceil(bytes.length / 100) }, (_, i) => bytes.subarray(i * 100, i * 100 + 100))))).toMatchObject({ database: "mysql" });
});

it("leaves room on the disk, and tidies up after a copy that was cut off", async () => {
  const place = join(dir, "kept");
  await expect(add(createBackups({ dir: place, box: null, freeBytes: () => 1000 }), archive())).rejects.toThrow("There is not enough room for the backup.");
  expect(readdirSync(place)).toEqual([]);
  writeFileSync(join(place, "x.backup.partial"), "");
  writeFileSync(join(place, `${"a".repeat(8)}-aaaa-aaaa-aaaa-${"a".repeat(12)}.json`), "{");
  expect(createBackups({ dir: place, box: null }).list()).toEqual([]);
  expect(readdirSync(place).filter((name) => name.endsWith(".partial"))).toEqual([]);
});

it("passes on why the copy stopped", async () => {
  const backups = createBackups({ dir: join(dir, "kept"), box: null });
  await expect(backups.add(async (out) => { out.write("x"); throw new Error("Lost"); })).rejects.toThrow("Lost");
  await expect(backups.add((out) => pipeline(createReadStream(join(dir, "missing")), out))).rejects.toThrow("ENOENT");
});
