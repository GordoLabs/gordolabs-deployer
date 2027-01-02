import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { DeployError, type DeploymentRecord } from "../../src/shared/internal";
import { COMMIT, DOMAIN, gate, input, NEWER, record, setup, TRACKER, TRACKER_REPOSITORY } from "./fakes";

const steps = (log: string[]): string[] => log.filter((line) => !line.startsWith("save"));
const broken = new DeployError({ title: "The data could not be copied.", hint: "Look at the disk." });
const PRODUCT = { ...TRACKER, questions: [], database: { engines: ["postgres" as const], env: { DATABASE_URL: "{url}" } }, storage: { env: { S3_BUCKET: "{bucket}" } } };

type T = ReturnType<typeof setup>;
async function backUp(t: T, domain?: string) {
  const result = await t.manager.backUp("one", domain);
  await t.manager.idle("one");
  return result;
}
/** A backup of the deployment "one", in a Deployer that has nothing else. */
async function deleted(over: Partial<DeploymentRecord> = {}): Promise<T> {
  const t = setup([record(over)]);
  if (over.product === "tracker") Object.assign(t.state, { shelved: true, tracker: PRODUCT });
  expect(await backUp(t, over.settings?.domain ?? DOMAIN)).toEqual({ ok: true, value: null });
  t.log.length = 0;
  return t;
}
const library = (over: Parameters<typeof input>[0]): Partial<DeploymentRecord> =>
  ({ product: "tracker", definition: PRODUCT as never, repository: TRACKER_REPOSITORY, settings: input(over) });
async function again(t: T, target: Parameters<T["manager"]["create"]>[0] = "digitalocean", product?: string) {
  const made = await t.manager.create(target, product, undefined, undefined, undefined, "backup-1");
  if (!made.ok) throw new Error(made.error.title);
  return made.value;
}
async function deploy(t: T, id: string) {
  await t.manager.connect(id, { target: "digitalocean", token: "fake-provider-token" } as never, false);
  expect(await t.manager.plan(id)).toMatchObject({ ok: true });
  await t.manager.idle(id);
  expect(await t.view(id)).toMatchObject({ stage: "review", error: null });
  await t.manager.apply(id);
  await t.manager.idle(id);
}

it("backs up a deployment and leaves it running", async () => {
  const t = setup([record()]);
  // New numbers wait for each other a moment.
  t.state.backup.wait = new Promise((later) => setTimeout(later, 300));
  const { add } = t.backups;
  t.backups.add = (fill, onBytes) => (onBytes?.(5 * 1024 ** 2), add(fill, onBytes));
  expect(await backUp(t)).toEqual({ ok: true, value: null });
  expect(steps(t.log)).toEqual(["copy data", "keep backup"]);
  expect(await t.view()).toMatchObject({ stage: "ready", turning: null, problem: null, canBackUp: true });
  expect(t.saved.get("one")).toMatchObject({ ready: true, installFailed: false });
  expect(t.views.some((v) => v.turning === "backup" && v.progress.some((s) => s.note === "5 MB"))).toBe(true);
  expect(await t.manager.backups()).toEqual([{
    id: "backup-1", product: "draftmesh", productName: "DraftMesh", domain: DOMAIN, target: "digitalocean", createdAt: "2026-01-02T03:04:05.000Z", bytes: 5 * 1024 ** 2,
    repository: record().repository, branch: "main", without: [], neededBy: null,
  }]);
});

it("remembers during the copy that the product has to be started again", async () => {
  const t = setup([record()]);
  const { wait, open } = gate();
  t.state.backup.wait = wait;
  await t.manager.backUp("one");
  await expect.poll(() => t.log).toContain("copy data");
  expect(t.manager.critical()).toBe(true);
  // What the next start of the app finds if it is closed now.
  expect(t.saved.get("one")).toMatchObject({ ready: false, installFailed: true });
  open();
  await t.manager.idle("one");
  expect(t.saved.get("one")).toMatchObject({ ready: true, installFailed: false });
});

it("opens remote access for the copy alone when it was off", async () => {
  const t = setup([record({ sshCidr: "" })]);
  t.state.plan = [{ address: "digitalocean_firewall.this", type: "digitalocean_firewall", action: "update" }];
  await backUp(t);
  expect(steps(t.log)).toEqual(["plan", "apply", "copy data", "keep backup", "plan", "apply"]);
  expect(t.runs.map((run) => run.vars.ssh)).toEqual(["203.0.113.7/32", ""]);
  expect(t.saved.get("one")).toMatchObject({ sshCidr: "", ready: true });
});

it.each([
  ["the server could not make the copy", { problem: broken, running: true }, [], true],
  ["the product did not start again", { problem: broken, running: false }, ["follow, install again"], true],
  ["the connection was lost", { lost: broken }, ["follow, install again"], true],
  ["the file is damaged", { fault: broken }, [], true],
])("keeps the deployment when %s", async (_what, state, after, ready) => {
  for (const domain of [undefined, DOMAIN]) {
    const t = setup([record()]);
    Object.assign(t.state.backup, state);
    await backUp(t, domain);
    expect(t.log).not.toContain("destroy");
    // With "then delete", the product was to stay stopped, so it has to be started.
    const stopped = domain !== undefined && "fault" in state;
    expect(steps(t.log).filter((line) => line.startsWith("follow"))).toEqual(stopped ? ["follow, install again"] : after);
    expect(await t.view()).toMatchObject({ stage: "ready", turning: null, problem: { title: broken.user.title } });
    expect(t.saved.get("one")).toMatchObject({ ready, installFailed: false });
    expect(await t.manager.backups()).toEqual([]);
  }
});

it("deletes only after the backup is kept", async () => {
  const t = setup([record()]);
  expect(await backUp(t, "other.example.com")).toMatchObject({ ok: false, error: { title: "The web address does not match." } });
  await backUp(t, DOMAIN);
  expect(steps(t.log)).toEqual(["copy data and stay stopped", "keep backup", "discard", "destroy", "cleanup", "remove folder"]);
  expect(t.removed).toEqual(["one"]);
  expect(await t.manager.backups()).toHaveLength(1);
});

it("starts the product again when the deletion can't begin", async () => {
  const t = setup([record()]);
  t.deps.terraform.destroy = async () => { throw new DeployError({ title: "The cloud is down.", hint: "Later." }); };
  await backUp(t, DOMAIN);
  expect(steps(t.log)).toContain("follow, install again");
  expect(await t.view()).toMatchObject({ stage: "ready", problem: { title: "The cloud is down." } });
  expect(await t.manager.backups()).toHaveLength(1);
});

it.each<[string, Partial<DeploymentRecord>]>([
  ["a Deployer", { product: "deployer" }], ["one that is off", { off: "off", ready: false }], ["one whose tables it can't copy", { target: "aws", settings: input({ database: { kind: "dynamodb" } }) }], ["one that is not finished", { ready: false }], ["one that was never deployed", { hasResources: false, applied: false, ready: false }],
])("does not back up %s", async (_what, over) => {
  const t = setup([record(over)]);
  await t.manager.list();
  expect((await t.manager.backUp("one")).ok).toBe(false);
  await t.manager.shutdown();
  expect(t.log).not.toContain("copy data");
  // The unfinished one has finished since.
  expect((await t.view()).canBackUp).toBe(over.ready === false && !over.off && over.applied !== false);
});

it("deploys a backup again: first a new server, then the data, then the installation again", async () => {
  const t = await deleted({ settings: input({ allowedNetworks: ["203.0.113.0/24"] }) });
  const view = await again(t);
  expect(view).toMatchObject({ stage: "draft", settings: { domain: DOMAIN, region: "nyc3", allowedNetworks: ["203.0.113.0/24"] }, restoring: { domain: DOMAIN } });
  expect((await t.manager.backups())[0]!.neededBy).toBe(DOMAIN);
  expect(await t.manager.removeBackup("backup-1")).toMatchObject({ ok: false, error: { title: "A deployment still needs this backup." } });
  await deploy(t, view.id);
  expect(steps(t.log).slice(-4)).toEqual(["apply", "follow", `restore ${DOMAIN}`, "follow, install again"]);
  expect(await t.view(view.id)).toMatchObject({ stage: "ready", restoring: null, finishing: { restore: { state: "done" } } });
  expect(t.saved.get(view.id)).toMatchObject({ restore: null, ready: true, installFailed: false });
  // The setup link of the empty server would make an owner who is gone a moment later.
  expect(t.views.filter((v) => v.restoring).every((v) => !v.finishing?.setupLinkReady)).toBe(true);
  expect(await t.manager.removeBackup("backup-1")).toEqual({ ok: true, value: null });
});

it("goes on with the data after a failure, without waiting for a site that is stopped", async () => {
  const t = await deleted();
  const { id } = await again(t);
  t.state.backup.restoreProblem = broken;
  await deploy(t, id);
  expect(await t.view(id)).toMatchObject({ stage: "failed", error: { title: broken.user.title }, finishing: { restore: { state: "failed" } }, canTurnOff: false });
  expect(t.saved.get(id)).toMatchObject({ restore: { backup: "backup-1", begun: true }, ready: false });
  t.log.length = 0;
  t.state.backup.restoreProblem = null;
  await t.manager.resume(id);
  await t.manager.idle(id);
  expect(steps(t.log)).toEqual([`restore ${DOMAIN}`, "follow, install again"]);
  expect(await t.view(id)).toMatchObject({ stage: "ready" });
});

it("does not put data under a version that is older than the one that made it", async () => {
  const t = await deleted();
  const { id } = await again(t);
  t.state.source.commit = NEWER;
  for (const [ahead, stage] of [[false, "failed"], [null, "failed"], [true, "review"]] as const) {
    t.state.ahead = ahead;
    await t.manager.connect(id, { target: "digitalocean", token: "fake-provider-token" } as never, false);
    await t.manager.plan(id);
    await t.manager.idle(id);
    expect((await t.view(id)).stage).toBe(stage);
  }
  expect(t.backups.kept.get("backup-1")!.commit).toBe(COMMIT);
});

it("asks for a place for the data that is like the one it had", async () => {
  const t = await deleted(library({ database: { kind: "machine", engine: "postgres", size: "s", diskGb: 20 } }));
  const view = await again(t, "digitalocean", "tracker");
  expect(view.settings.database).toEqual({ kind: "machine", engine: "postgres", size: "s", diskGb: 20 });
  const save = (database: Parameters<typeof input>[0]) => t.manager.saveSettings(view.id, input(database));
  expect(await save({ database: null })).toMatchObject({ ok: false, fields: { database: expect.stringContaining("PostgreSQL") } });
  expect(await save({ database: { kind: "managed", size: "db" } })).toMatchObject({ ok: true });
  expect(await t.manager.create("server", "tracker", undefined, undefined, undefined, "backup-1")).toMatchObject({ ok: false, error: { title: "The database in this backup has no place there." } });
  const elsewhere = await again(t, "gcp", "tracker");
  expect(elsewhere.settings).toMatchObject({ region: "", size: "", database: { kind: "machine", engine: "postgres", size: "" } });
});

it("keeps data that was on the server on the server", async () => {
  const t = await deleted(library({}));
  const view = await again(t, "digitalocean", "tracker");
  expect(await t.manager.saveSettings(view.id, input({ storage: { kind: "managed" }, database: { kind: "managed", size: "db" } }))).toMatchObject({ ok: false, fields: { database: expect.any(String), storage: expect.any(String) } });
});

it("refuses a backup of another product, or one that is gone", async () => {
  const t = await deleted();
  t.state.shelved = true;
  expect((await t.manager.create("digitalocean", "tracker", undefined, undefined, undefined, "backup-1")).ok).toBe(false);
  expect((await t.manager.create("digitalocean", "draftmesh", undefined, undefined, undefined, "backup-9")).ok).toBe(false);
  expect(await t.manager.list()).toEqual([]);
});

it("saves a copy of a backup, and takes one in", async () => {
  const dir = mkdtempSync(join(tmpdir(), "backup-"));
  try {
    const t = await deleted();
    const names: string[] = [];
    t.deps.placeForBackup = async (name) => (names.push(name), names.length === 1 ? join(dir, name) : null);
    expect(await t.manager.saveBackup("backup-1")).toEqual({ ok: true, value: null });
    expect(names).toEqual([`${DOMAIN}-2026-01-02.tar.gz`]);
    expect(JSON.parse(readFileSync(join(dir, names[0]!), "utf8"))).toMatchObject({ domain: DOMAIN });
    expect(await t.manager.saveBackup("backup-1")).toEqual({ ok: true, value: null });
    expect((await t.manager.saveBackup("backup-9")).ok).toBe(false);

    expect(await t.manager.addBackup()).toEqual({ ok: true, value: null });
    t.deps.chooseBackup = async () => join(dir, names[0]!);
    expect(await t.manager.addBackup()).toMatchObject({ ok: true, value: { id: "backup-2", domain: DOMAIN } });
    t.deps.chooseBackup = async () => join(dir, "missing");
    expect(await t.manager.addBackup()).toMatchObject({ ok: false, error: { title: "The file could not be read." } });
    writeFileSync(join(dir, "other"), "x");
    const sent = new PassThrough();
    sent.end(readFileSync(join(dir, names[0]!)));
    expect(await t.manager.takeBackup(sent)).toMatchObject({ ok: true, value: { id: "backup-3" } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
