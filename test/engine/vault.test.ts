import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createVault, SEALED } from "../../src/engine/vault";
import { DeployError } from "../../src/shared/internal";
import { createBox } from "../../src/web/box";

let dir: string;
const state = (): string => join(dir, "state/terraform.tfstate");
const key = (): string => join(dir, "ssh/id_ed25519");
const make = (fill = 1) => createVault(createBox(Buffer.alloc(32, fill)));
const files = (): string[] => ["", "state", "ssh"].flatMap((name) => readdirSync(join(dir, name), { withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(name, f.name))).sort();

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dm-vault-"));
  for (const name of ["state", "ssh"]) mkdirSync(join(dir, name));
  writeFileSync(state(), "resources and passwords");
  writeFileSync(`${state()}.backup`, "older passwords");
  writeFileSync(key(), "the key");
  writeFileSync(join(dir, "plan.bin"), Buffer.from([0, 255, 128, 10]));
  writeFileSync(join(dir, "record.json"), "{}");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it("encrypts what an earlier version left plain, and gives all of it back while something runs", async () => {
  const vault = make();
  vault.tidy(dir);
  expect(files()).toEqual(["plan.bin.sealed", "record.json", "ssh/id_ed25519.sealed", "state/terraform.tfstate.backup.sealed", "state/terraform.tfstate.sealed"]);
  for (const name of files()) expect(readFileSync(join(dir, name)).includes("password")).toBe(false);
  expect(vault.read(state())).toBe("resources and passwords");
  await vault.within(dir, async () => {
    expect(readFileSync(key(), "utf8")).toBe("the key");
    expect([...readFileSync(join(dir, "plan.bin"))]).toEqual([0, 255, 128, 10]);
    // A second one inside, and tidying, leave the files alone.
    await vault.within(dir, async () => undefined);
    vault.tidy(dir);
    expect(existsSync(state())).toBe(true);
    writeFileSync(state(), "newer");
    rmSync(join(dir, "plan.bin"));
  });
  expect(vault.read(state())).toBe("newer");
  expect(files()).toEqual(["record.json", "ssh/id_ed25519.sealed", "state/terraform.tfstate.backup.sealed", "state/terraform.tfstate.sealed"]);
});

it("encrypts again after a failure, and after a crash takes the plain file as the newer one", async () => {
  await expect(make().within(dir, async () => { writeFileSync(state(), "half done"); throw new Error("stopped"); })).rejects.toThrow("stopped");
  expect(existsSync(state())).toBe(false);
  writeFileSync(state(), "written just before the crash");
  const vault = make();
  expect(vault.read(state())).toBe("written just before the crash");
  vault.tidy(dir);
  expect(vault.read(state())).toBe("written just before the crash");
});

it("says what is wrong when the key is another one, and changes nothing", async () => {
  make().tidy(dir);
  const before = files();
  const work = async (): Promise<void> => { throw new Error("must not run"); };
  await expect(make(2).within(dir, work)).rejects.toThrow(DeployError);
  expect(() => make(2).read(key())).toThrow(DeployError);
  expect(files()).toEqual(before);
  expect(before.every((name) => name.endsWith(SEALED) || name === "record.json")).toBe(true);
});
