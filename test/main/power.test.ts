import { afterEach, expect, it, vi } from "vitest";
import { DeployError, type DeploymentRecord } from "../../src/shared/internal";
import { change, DOMAIN, gate, input, record, setup, TOKEN } from "./fakes";

const without = (log: string[]): string[] => log.filter((line) => !line.startsWith("save"));
const aws = (over: Partial<DeploymentRecord> = {}): DeploymentRecord => record({ target: "aws", ...over });
const broken = new DeployError({ title: "The cloud is down.", hint: `Later ${TOKEN}` });

afterEach(() => vi.useRealTimers());

it("turns a server at DigitalOcean off by deleting it, and makes a new one without asking again", async () => {
  const t = setup([record()]);
  expect(await t.manager.turnOff("one")).toEqual({ ok: true, value: null });
  await t.manager.idle("one");
  expect(without(t.log)).toEqual(["power off", "destroy only droplet"]);
  expect(await t.view()).toMatchObject({ stage: "off", off: "off", rebuilds: true, turning: null, error: null, problem: null });
  expect(t.saved.get("one")).toMatchObject({ off: "off", applied: true, hasResources: true, ready: false });
  expect(t.views.filter((v) => v.stage === "applying").every((v) => v.turning === "off")).toBe(true);

  t.log.length = 0;
  t.state.plan = [change("digitalocean_droplet"), change("digitalocean_firewall"), change("digitalocean_volume", "update")];
  expect((await t.manager.turnOn("one")).ok).toBe(true);
  await t.manager.idle("one");
  expect(without(t.log)).toEqual(["power on", "plan", "apply", "follow"]);
  expect(await t.view()).toMatchObject({ stage: "ready", off: null, turning: null });
  // The new machine has a key of its own.
  expect(t.saved.get("one")).toMatchObject({ off: null, applied: true, ready: true, hostKey: "SHA256:new" });
});

it.each([
  ["would delete something", () => undefined, [change("digitalocean_droplet"), change("digitalocean_record", "delete")]],
  ["contains settings that changed meanwhile", async (t: ReturnType<typeof setup>) => void await t.manager.saveSettings("one", input({ size: "big" })), [change("digitalocean_droplet")]],
] as const)("shows the plan first when it %s", async (_what, before, plan) => {
  const t = setup([record({ off: "off", ready: false })]);
  await before(t);
  t.state.plan = [...plan];
  expect((await t.manager.turnOn("one")).ok).toBe(true);
  await t.manager.idle("one");
  expect(await t.view()).toMatchObject({ stage: "review", off: "off" });
  expect(t.log).not.toContain("apply");
  expect((await t.manager.discardPlan("one")).ok).toBe(true);
  expect(await t.view()).toMatchObject({ stage: "off", off: "off" });
  await t.manager.turnOn("one");
  await t.manager.idle("one");
  if ((await t.view()).stage === "review") expect((await t.manager.apply("one")).ok).toBe(true);
  await t.manager.idle("one");
  expect(await t.view()).toMatchObject({ stage: "ready", off: null });
});

it("only starts the server again where nothing was deleted", async () => {
  const t = setup([aws()]);
  await t.manager.turnOff("one");
  await t.manager.idle("one");
  expect(without(t.log)).toEqual(["power off"]);
  expect(await t.view()).toMatchObject({ stage: "off", off: "off", rebuilds: false });
  await t.manager.turnOn("one");
  await t.manager.idle("one");
  expect(without(t.log)).toEqual(["power off", "power on", "follow"]);
  expect(await t.view()).toMatchObject({ stage: "ready", off: null });
});

it.each(["digitalocean", "aws"] as const)("stays between on and off after a failure at %s, and goes on in either direction", async (target) => {
  const t = setup([record({ target })]);
  t.state.powerError = broken;
  await t.manager.turnOff("one");
  await t.manager.idle("one");
  const view = await t.view();
  expect(view).toMatchObject({ stage: "off", off: "partly", rebuilds: false, problem: { title: "The cloud is down." } });
  expect(JSON.stringify(t.views)).not.toContain(TOKEN);
  await t.manager.turnOn("one");
  await t.manager.idle("one");
  expect(await t.view()).toMatchObject({ stage: "off", off: "partly" });
  t.state.powerError = null;
  // Everything was still there, and runs again.
  t.state.plan = [];
  await t.manager.turnOn("one");
  await t.manager.idle("one");
  expect(await t.view()).toMatchObject({ stage: "ready", off: null, problem: null });
  await t.manager.turnOff("one");
  await t.manager.idle("one");
  expect(await t.view()).toMatchObject({ stage: "off", off: "off" });
});

it("changes nothing when the details are for another account, or are missing", async () => {
  const t = setup([record()]);
  t.state.account = { accountId: "other", accountLabel: "Other" };
  expect(await t.manager.turnOff("one")).toMatchObject({ ok: false, error: { title: "This is a different account." } });
  t.secrets.clear();
  expect((await t.manager.turnOff("one")).ok).toBe(false);
  expect(t.log).toEqual([]);
  expect(await t.view()).toMatchObject({ stage: "ready", off: null });
});

it.each<[string, Partial<DeploymentRecord>, boolean]>([
  ["a cloud server", {}, true],
  ["a Deployer server that is only stopped", { product: "deployer", target: "aws" }, true],
  // It may have updated itself, and would come back older than its data.
  ["a Deployer server that would be made anew", { product: "deployer" }, false],
  ["the user's own server", { target: "server", server: { host: "203.0.113.9", port: 22, user: "root" } }, false],
  ["a deployment that did not finish", { applied: false }, false],
  ["one that is being deleted", { applied: false, removing: true }, false],
])("offers it or not: %s", async (_what, over, can) => {
  const t = setup([record(over)]);
  expect((await t.view()).canTurnOff).toBe(can);
  expect((await t.manager.turnOff("one")).ok).toBe(can);
  await t.manager.idle("one");
});

it("refuses what needs a running server", async () => {
  const t = setup([aws({ off: "off", ready: false })]);
  const { manager: m } = t;
  const refused = [
    await m.plan("one"), await m.saveSettings("one", input()), await m.upgrade("one"), await m.setSsh("one", true), await m.setWebLimit("one", true), await m.openSite("one"),
    await m.renewSetupLink("one"), await m.updateDns("one"), await m.resume("one"), await m.replaceKey("one"), await m.switchSource("one", "common"), await m.turnOff("one"),
  ];
  for (const result of refused) expect(result).toMatchObject({ ok: false, error: { title: expect.stringMatching(/turned off/) } });
  expect(t.log).toEqual([]);
  expect(await setup([aws()]).manager.turnOn("one")).toMatchObject({ ok: false, error: { title: "This deployment is not turned off." } });
});

it("deletes one that is off, after waking a database that needs a last snapshot", async () => {
  for (const [target, first] of [["aws", ["wake"]], ["digitalocean", []]] as const) {
    const t = setup([record({ target, off: "off", ready: false })]);
    expect((await t.manager.destroy("one", DOMAIN)).ok).toBe(true);
    await t.manager.idle("one");
    expect(without(t.log).filter((l) => l !== "discard")).toEqual([...first, "destroy", "cleanup", "remove folder"]);
    expect(t.removed).toEqual(["one"]);
  }
});

it("turns a managed database off again that AWS has started, until it is turned on", async () => {
  vi.useFakeTimers();
  const settings = input({ database: { kind: "managed", size: "small" } });
  const t = setup([aws({ off: "off", ready: false, settings })]);
  await t.manager.list();
  const looks = (): number => t.log.filter((l) => l === "keep off").length;
  await vi.advanceTimersByTimeAsync(11_000);
  expect(looks()).toBe(1);
  t.state.powerError = broken;
  await vi.advanceTimersByTimeAsync(60 * 60_000 + 1000);
  expect(looks()).toBe(2);
  expect((await t.view()).problem).toBeNull();
  t.state.powerError = null;
  await vi.advanceTimersByTimeAsync(60 * 60_000 + 1000);
  expect(looks()).toBe(3);
  await t.manager.turnOn("one");
  await t.manager.idle("one");
  await vi.advanceTimersByTimeAsync(5 * 60 * 60_000);
  expect(looks()).toBe(3);
  // Nothing to look after without such a database.
  const plain = setup([aws({ off: "off", ready: false })]);
  await plain.manager.list();
  await vi.advanceTimersByTimeAsync(60 * 60_000);
  expect(plain.log).toEqual([]);
});

it("is half-way after the app was closed meanwhile", async () => {
  const hold = gate();
  const t = setup([aws()]);
  t.deps.targets.aws.power!.off = async () => { await hold.wait; throw new Error("aborted"); };
  await t.manager.turnOff("one");
  await vi.waitFor(() => expect(t.saved.get("one")).toMatchObject({ off: "partly", ready: false }));
  expect(t.manager.critical()).toBe(true);
  const closed = t.manager.shutdown();
  hold.open();
  await closed;
  const again = setup([...t.saved.values()]);
  expect(await again.view()).toMatchObject({ stage: "off", off: "partly" });
});

const machine = input({ database: { kind: "machine", engine: "postgres", size: "small", diskGb: 20 } });
const share = { host: "10.0.0.5", port: 5432, network: {}, used: [{ slot: 1, id: "two", name: "git.example.com", gone: false }] };
const user = record({ id: "two", settings: input({ domain: "git.example.com", database: { kind: "shared", engine: "postgres", from: "one" } }), sharedData: { host: "10.0.0.5", port: 5432, network: {}, from: "one", name: DOMAIN, slot: 1 } });

it("keeps a data server on while other products use it", async () => {
  const t = setup([record({ settings: machine, share }), user]);
  expect((await t.view()).canTurnOff).toBe(false);
  expect(await t.manager.turnOff("one")).toMatchObject({ ok: false, error: { title: "Other products keep their database on this data server.", hint: "It has to stay on for git.example.com." } });
  expect(t.log).toEqual([]);
  // The product that uses it can go off.
  expect((await t.manager.turnOff("two")).ok).toBe(true);
  await t.manager.idle("two");
  expect(await t.view("two")).toMatchObject({ off: "off" });
  expect(t.saved.get("one")).toMatchObject({ off: null });
  // Even then its data is there, at an address it knows.
  expect((await t.manager.turnOff("one")).ok).toBe(false);

  const left = setup([record({ settings: machine, share: { ...share, used: [{ ...share.used[0]!, gone: true }] } })]);
  expect((await left.view()).canTurnOff).toBe(true);
});

it("offers no data server that is off", async () => {
  const other = record({ id: "three", hasResources: false, applied: false, everApplied: false });
  const offered = async (off: DeploymentRecord["off"]) => (await setup([record({ settings: machine, share: { ...share, used: [] }, off }), other]).view("three")).dataServers.length;
  expect([await offered(null), await offered("partly"), await offered("off")]).toEqual([1, 0, 0]);
});
