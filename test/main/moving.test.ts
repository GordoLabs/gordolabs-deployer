import { expect, it } from "vitest";
import type { DatabaseSettings, StorageSettings } from "../../src/shared/contract";
import { DeployError, type DeploymentRecord, type PlannedChange } from "../../src/shared/internal";
import { gate, input, NEWER, record, setup, TRACKER, TRACKER_REPOSITORY } from "./fakes";

const OWN = { database: { service: "db", folder: "postgres" }, folders: { uploads: "uploads" } };
const PRODUCT = {
  ...TRACKER, questions: [], database: { engines: ["postgres" as const, "mysql" as const], env: { DATABASE_URL: "{url}" }, own: OWN.database }, storage: { env: { S3_BUCKET: "{bucket}" }, folders: OWN.folders },
};
const own: DatabaseSettings = { kind: "own", engine: "postgres", host: "db.example.com", port: 5432, name: "app", username: "app", tls: true };
const bucket: StorageSettings = { kind: "own", endpoint: "https://s3.example.com", region: "us-east-1", bucket: "files", accessKeyId: "AKIAEXAMPLE" };
const managed: DatabaseSettings = { kind: "managed", size: "db-s-1vcpu-1gb" };
const machine: DatabaseSettings = { kind: "machine", engine: "postgres", size: "s-2vcpu-4gb", diskGb: 20 };
const secretAnswers = { databasePassword: "example-database", storageSecret: "example-storage" };
const UPDATE: PlannedChange[] = [{ address: "terraform_data.deploy", type: "terraform_data", action: "replace" }];
const broken = new DeployError({ title: "It broke.", hint: "Try again." });

const library = (over: Partial<DeploymentRecord> = {}, product: object = PRODUCT) => {
  const t = setup([record({ product: "tracker", definition: product as never, repository: TRACKER_REPOSITORY, ...over })]);
  Object.assign(t.state, { shelved: true, tracker: product, plan: UPDATE });
  return t;
};
type T = ReturnType<typeof library>;
const steps = (t: T): string[] => t.log.filter((line) => !line.startsWith("save"));
const save = (t: T, over: Parameters<typeof input>[0]) => t.manager.saveSettings("one", input({ secretAnswers, ...over }));
async function planned(t: T, over: Parameters<typeof input>[0]): Promise<void> {
  expect(await save(t, over)).toMatchObject({ ok: true });
  expect(await t.manager.plan("one")).toMatchObject({ ok: true });
  await t.manager.idle("one");
  expect(await t.view()).toMatchObject({ stage: "review", error: null });
  t.log.length = 0;
}
async function apply(t: T): Promise<void> {
  await t.manager.apply("one");
  await t.manager.idle("one");
}

it("copies first, then changes the server, then puts the data in its new place", async () => {
  const t = library();
  await planned(t, { database: own, storage: bucket });
  expect(await t.view()).toMatchObject({ review: { moves: { database: true, files: true } }, dataMoves: { database: null, storage: null } });
  await apply(t);
  expect(steps(t)).toEqual([
    "try database files", "copy data and stay stopped", "keep backup", "plan", "apply", "follow, install again", "restore docs.example.com to database=own files=own", "follow, install again",
  ]);
  expect(t.saved.get("one")).toMatchObject({ restore: null, ready: true, installFailed: false, settings: { database: own, storage: bucket } });
  expect([...t.backups.kept.values()]).toMatchObject([{ settings: { database: null, storage: null }, moving: { database: "postgres", files: true } }]);
  expect(await t.view()).toMatchObject({ stage: "ready", dataMoves: { database: own, storage: bucket }, restoring: null });
  // Nothing asks for the copy any more.
  expect(await t.manager.removeBackup("backup-1")).toMatchObject({ ok: true });
  expect(JSON.stringify([...t.saved.values(), t.views])).not.toContain("example-database");
});

it("lets the plan delete only what the data leaves", async () => {
  const t = library({ settings: input({ database: managed, storage: { kind: "managed" } }) });
  await planned(t, { database: null, storage: { kind: "managed" } });
  expect(t.runs.at(-1)).toMatchObject({ inUse: true, leaves: { database: true, files: false } });
  await apply(t);
  expect(t.saved.get("one")!.settings.database).toBeNull();
  const same = library({ settings: input({ database: managed }) });
  await planned(same, { database: { ...managed, size: "db-s-2vcpu-4gb" } });
  expect(same.runs.at(-1)!.leaves).toBeUndefined();
  expect((await same.view()).review!.moves).toBeNull();
  await apply(same);
  expect(steps(same)).toEqual(["apply", "follow"]);
});

it("has the provider look again at what it is about to make", async () => {
  const t = library();
  await planned(t, { database: managed });
  expect(t.state.prepared.at(-1)).toMatchObject({ applied: false, settings: { database: managed } });
});

it.each<[string, (t: T) => void, string, string[]]>([
  ["the new place does not do", (t) => { t.state.backup.placeProblem = broken; }, "It broke.", ["try database"]],
  ["the copy fails", (t) => { t.state.backup.problem = broken; }, "It broke.", ["try database", "copy data and stay stopped"]],
  ["the copy is damaged", (t) => { t.state.backup.fault = broken; }, "It broke.", ["try database", "copy data and stay stopped", "keep backup"]],
  ["the plan is another one by now", (t) => { t.state.plan = [...UPDATE, { address: "digitalocean_droplet.this", type: "digitalocean_droplet", action: "replace" }]; }, "Something has changed",
    ["try database", "copy data and stay stopped", "keep backup", "plan", "discard"]],
])("changes nothing when %s, and starts the product again", async (_what, breaks, title, done) => {
  const t = library();
  await planned(t, { database: own });
  breaks(t);
  await apply(t);
  expect(steps(t).filter((line) => !line.startsWith("follow"))).toEqual(done);
  expect(t.log).not.toContain("apply");
  expect(t.saved.get("one")).toMatchObject({ settings: { database: null }, restore: null, ready: true, installFailed: false, hasResources: true });
  const view = await t.view();
  expect((view.error ?? view.problem)?.title).toContain(title);
  // It can be tried again without typing it all once more.
  expect(view.settings.database).toEqual(own);
  expect(view.dataMoves).toEqual({ database: null, storage: null });
});

it("says during the copy that the product has to be started again", async () => {
  const t = library();
  await planned(t, { database: own });
  const { wait, open } = gate();
  t.state.backup.wait = wait;
  await t.manager.apply("one");
  await expect.poll(() => t.log).toContain("copy data and stay stopped");
  expect(t.saved.get("one")).toMatchObject({ ready: false, installFailed: true, restore: null, settings: { database: null } });
  expect(t.manager.critical()).toBe(true);
  open();
  await t.manager.idle("one");
  expect(await t.view()).toMatchObject({ stage: "ready" });
});

it("turns remote access off again when it was off", async () => {
  const t = library({ sshCidr: "" });
  await planned(t, { database: own });
  await apply(t);
  await expect.poll(() => t.saved.get("one")!.sshCidr).toBe("");
  await t.manager.idle("one");
  expect(t.saved.get("one")).toMatchObject({ ready: true, sshCidr: "" });
  expect(t.runs.at(-1)!.vars.ssh).toBe("");

  const failing = library({ sshCidr: "" });
  await planned(failing, { database: own });
  failing.state.backup.placeProblem = broken;
  await apply(failing);
  expect(failing.saved.get("one")).toMatchObject({ sshCidr: "", ready: true });
});

it("goes on from its copy after a failure on the way, and can still go back", async () => {
  const t = library();
  await planned(t, { database: own });
  t.state.backup.restoreProblem = broken;
  await apply(t);
  expect(t.saved.get("one")).toMatchObject({ ready: false, restore: { backup: "backup-1", begun: true, moving: { database: true, files: false } } });
  expect(await t.view()).toMatchObject({ stage: "failed", restoring: { moving: true }, dataMoves: { database: own } });
  expect(await t.manager.removeBackup("backup-1")).toMatchObject({ ok: false });
  // Somebody else's database, and the other half, are not part of it.
  expect(await save(t, { database: { ...own, host: "other.example.com" } })).toMatchObject({ ok: false, fields: { database: expect.stringContaining("the one you moved to") } });
  expect(await save(t, { database: own, storage: bucket })).toMatchObject({ ok: false, fields: { storage: expect.stringContaining("has not finished") } });
  t.state.backup.restoreProblem = null;
  await planned(t, { database: null });
  expect(t.runs.at(-1)!.leaves).toEqual({ database: true, files: false });
  await apply(t);
  expect(steps(t)).toEqual(["apply", "restore docs.example.com to database=here files=here", "follow, install again"]);
  expect(t.saved.get("one")).toMatchObject({ restore: null, ready: true, settings: { database: null } });
});

it.each<[string, Partial<DeploymentRecord>, object, Parameters<typeof input>[0], "database" | "storage", string]>([
  ["to another kind of database", { settings: input({ database: own }) }, PRODUCT, { database: { ...own, engine: "mysql" } }, "database", "can't turn that into MySQL"],
  ["from its own PostgreSQL to MySQL", {}, PRODUCT, { database: { ...own, engine: "mysql" } }, "database", "can't turn that into MySQL"],
  ["a database that the product says nothing about", {}, { ...PRODUCT, database: { ...PRODUCT.database, own: undefined } }, { database: own }, "database", "does not say how"],
  ["files that the product says nothing about", {}, { ...PRODUCT, storage: { ...PRODUCT.storage, folders: undefined } }, { storage: bucket }, "storage", "does not say where"],
  ["files back to where the product can't read them", { settings: input({ storage: bucket }) }, { ...PRODUCT, storage: { env: PRODUCT.storage.env, stay: true } }, {}, "storage", "can't bring files back"],
  ["anything while the site is not up", { ready: false }, PRODUCT, { database: own }, "database", "has to be up"],
])("does not move %s", async (_what, over, product, settings, field, message) => {
  const t = library(over, product);
  expect(await save(t, settings)).toMatchObject({ ok: false, fields: { [field]: expect.stringContaining(message) } });
});

it("does not move together with an update", async () => {
  const t = library();
  t.state.source.commit = NEWER;
  await t.manager.upgrade("one");
  await t.manager.idle("one");
  expect(await t.view()).toMatchObject({ stage: "review" });
  expect(await save(t, { database: own })).toMatchObject({ ok: false, fields: { database: expect.stringContaining("Install the update first") } });
});

it("leaves a shared data server only once its data has arrived elsewhere", async () => {
  const address = { host: "10.1.1.1", port: 5432, network: { tag: "git-database" } };
  const shared: DatabaseSettings = { kind: "shared", engine: "postgres", from: "git" };
  const git = record({ id: "git", product: "tracker", definition: PRODUCT as never, repository: TRACKER_REPOSITORY, settings: input({ domain: "git.example.com", database: machine }), share: { ...address, used: [{ slot: 1, id: "one", name: "docs.example.com", gone: false }] } });
  const one = record({ product: "tracker", definition: PRODUCT as never, repository: TRACKER_REPOSITORY, settings: input({ database: shared }), sharedData: { ...address, from: "git", name: "git.example.com", slot: 1 } });
  const t = setup([git, one]);
  Object.assign(t.state, { shelved: true, tracker: PRODUCT, plan: UPDATE });
  Object.assign(t.state.outputs, { data_shares_key: "example-key" });
  await t.deps.store.setAnswers("one", { databasePassword: "example" });
  await planned(t, { database: null });
  const used = () => t.saved.get("git")!.share!.used;
  expect(used()).toMatchObject([{ gone: false }]);
  // Whose database others use stays.
  expect(await t.manager.saveSettings("git", input({ domain: "git.example.com" }))).toMatchObject({ ok: false, fields: { database: expect.stringContaining("keeps its database") } });
  await apply(t);
  expect(used()).toMatchObject([{ id: "one", gone: true }]);
  expect(t.saved.get("one")).toMatchObject({ sharedData: null, ready: true });
});

it("keeps an automatic update out until the move is over", async () => {
  const t = library({ environment: "dev" });
  const update = () => t.manager.updateAfterChecks("one", NEWER, "dev");
  await planned(t, { database: own });
  t.state.source.commit = NEWER;
  await t.manager.lookForUpdate("one");
  // The plan waits for a person.
  expect(await update()).toMatchObject({ ok: false, error: { title: "Another plan waits for a person." } });
  const { wait, open } = gate();
  t.state.backup.wait = wait;
  t.state.backup.restoreProblem = broken;
  await t.manager.apply("one");
  await expect.poll(() => t.log).toContain("copy data and stay stopped");
  expect(await update()).toMatchObject({ ok: true, value: { state: "later" } });
  open();
  await t.manager.idle("one");
  // It stopped half-way, so the data is only in the copy.
  expect(t.saved.get("one")!.restore).not.toBeNull();
  expect(await update()).toMatchObject({ ok: false, error: { title: "This deployment is not finished." } });
  expect(t.saved.get("one")!.releaseCommit).not.toBe(NEWER);
  expect(t.log.filter((line) => line === "apply")).toHaveLength(1);
});

it("keeps an automatic update out after a move that could not begin", async () => {
  const t = library({ environment: "dev" });
  await planned(t, { database: own });
  t.state.backup.placeProblem = broken;
  await apply(t);
  t.state.source.commit = NEWER;
  await t.manager.lookForUpdate("one");
  expect(await t.manager.updateAfterChecks("one", NEWER, "dev")).toMatchObject({ ok: false, error: { title: "There are changes that nobody has deployed yet." } });
  expect(t.log).not.toContain("apply");
});
