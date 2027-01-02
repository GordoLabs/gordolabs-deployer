// Lists every version of the Terraform files that this repository ever had, by checksum, in
// src/move/known-templates.json. A Deployer server takes over a deployment only when the configuration that
// comes with it is made of these: Terraform runs what a configuration says, on that server.
// Run it after a change under terraform/ or locks/. It only adds, so a shallow checkout forgets nothing.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LIST = join(ROOT, "src/move/known-templates.json");
const sha256 = (data) => createHash("sha256").update(data).digest("hex");
const git = (...args) => execFileSync("git", args, { cwd: ROOT, maxBuffer: 1 << 28 });

/** Where a file ends up in a deployment's copy, or null when it is not part of the configuration. */
export function placeOf(path) {
  const file = /(?:^|\/)terraform\/((?:aws|azure|digitalocean|gcp|server|modules)\/.+)$/.exec(path)?.[1];
  if (file) return file;
  const lock = /(?:^|\/)locks\/(aws|azure|digitalocean|gcp)\.terraform\.lock\.hcl$/.exec(path)?.[1];
  return lock ? `${lock}/.terraform.lock.hcl` : null;
}

export function currentFiles() {
  return ["terraform", "locks"].flatMap((folder) => readdirSync(join(ROOT, folder), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(ROOT, join(entry.parentPath, entry.name)).replaceAll("\\", "/")))
    .flatMap((path) => { const place = placeOf(path); return place ? [[place, sha256(readFileSync(join(ROOT, path)))]] : []; });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const known = new Map(Object.entries(JSON.parse(readFileSync(LIST, "utf8"))).map(([place, sums]) => [place, new Set(sums)]));
  const add = (place, sum) => known.set(place, (known.get(place) ?? new Set()).add(sum));
  const blobs = new Map();
  for (const line of git("log", "--raw", "--no-abbrev", "--no-renames", "-m", "--format=").toString().split("\n")) {
    const [, blob, path] = /^:\S+ \S+ \S+ (\S+) \S+\t(.+)$/.exec(line) ?? [];
    const place = path && !/^0+$/.test(blob) ? placeOf(path) : null;
    if (place) blobs.set(`${place} ${blob}`, [place, blob]);
  }
  for (const [place, blob] of blobs.values()) add(place, sha256(git("cat-file", "blob", blob)));
  for (const [place, sum] of currentFiles()) add(place, sum);
  const sorted = Object.fromEntries([...known].sort(([a], [b]) => (a < b ? -1 : 1)).map(([place, sums]) => [place, [...sums].sort()]));
  writeFileSync(LIST, `${JSON.stringify(sorted, null, 2)}\n`);
}
