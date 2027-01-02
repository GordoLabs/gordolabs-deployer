import { describe, expect, it } from "vitest";
import type { DeploymentView, SettingsInput, Stage, TargetOptions } from "../../src/shared/contract";
import { fakeView, LIBRARY } from "../../src/renderer/fake-api";
import { infoOf } from "../../src/products";
import {
  cleanDomain, firstIncomplete, matchZone, mergeSettings, neighbour, numberErrors, railStep, screenFor, sortErrors, stepsFor, usableSizes,
  withClientSecret,
} from "../../src/renderer/steps";

const zone = (label: string, value = label) => ({ label, value });
const options: TargetOptions = {
  regions: [zone("East", "east"), zone("West", "west")],
  zones: [],
  sizes: [{ value: "small", label: "2 GB", memoryMb: 2048 }, { value: "medium", label: "4 GB", memoryMb: 4096 }],
  dnsZones: [], defaults: { region: "west", zone: "", size: "small" }, projects: null, databases: [], dnsNotice: null, notices: [],
};

describe("steps", () => {
  it("skips the server step for a server the user has", () => {
    expect(stepsFor("server", null)).not.toContain("server");
    expect(neighbour(fakeView({ target: "server" }), "address", 1)).toBe("signin");
    expect(neighbour(fakeView({ target: "aws" }), "address", 1)).toBe("server");
    expect(neighbour(fakeView({ target: "aws" }), "where", -1)).toBeNull();
  });

  it("asks where the data is only for a product that leaves the choice", () => {
    const library = { about: infoOf(LIBRARY) };
    expect(stepsFor("aws", fakeView().about)).not.toContain("data");
    expect(neighbour(fakeView({ ...library, target: "aws" }), "server", 1)).toBe("data");
    expect(neighbour(fakeView({ ...library, target: "server" }), "signin", -1)).toBe("data");
    expect(sortErrors(fakeView(library), { "answer.databasePassword": "a", "answer.password": "b" })).toEqual({ step: "data", unknown: [] });
    expect(sortErrors(fakeView(), { database: "a" })).toEqual({ step: null, unknown: ["a"] });
  });

  it("keeps the size of a data server to what the region has, until it exists", () => {
    const settings = { ...fakeView().settings, database: { kind: "machine" as const, engine: "postgres" as const, size: "gone", diskGb: 20 } };
    expect(mergeSettings(fakeView({ settings }), {}, options).database).toMatchObject({ size: mergeSettings(fakeView(), {}, options).size, diskGb: 20 });
    expect(mergeSettings(fakeView({ settings, hasResources: true }), {}, options).database).toEqual(settings.database);
    expect(numberErrors("aws", { ...settings, database: { ...settings.database, diskGb: Number.NaN } })).toHaveProperty("databaseDisk");
  });

  it("keeps the size of a database to what the region has, until it exists", () => {
    const settings = { ...fakeView().settings, database: { kind: "managed" as const, size: "gone" } };
    const offered = { ...options, databases: [zone("Small", "db-small")] };
    expect(mergeSettings(fakeView({ settings }), {}, offered).database).toEqual({ kind: "managed", size: "db-small" });
    expect(mergeSettings(fakeView({ settings, hasResources: true }), {}, offered).database).toEqual(settings.database);
    expect(mergeSettings(fakeView({ settings }), {}, options).database).toEqual(settings.database);
  });

  it("takes the size that suits the answers about the use, until the user picks one", () => {
    const usage = { people: "team", agents: "many", loss: "critical", files: "few", has: "none" } as const;
    const size = (value: string, memoryMb: number, steady?: boolean) => ({ value, label: value, memoryMb, ...(steady ? { steady } : {}) });
    const offered = { ...options, sizes: [size("s", 2048), size("m", 4096), size("l", 8192), size("steady", 8192, true)] };
    const settings = { ...fakeView().settings, database: { kind: "managed" as const, size: "" } };
    expect(mergeSettings(fakeView({ usage, settings }), {}, offered).size).toBe("steady");
    expect(mergeSettings(fakeView({ usage, settings }), { size: "s" }, offered).size).toBe("s");
    // The region has no managed database.
    expect(mergeSettings(fakeView({ usage, settings }), {}, offered).database).toBeNull();
  });

  it("lets the snapshot's stage decide, and ignores a visit while the app is at work", () => {
    const visit = { step: "address" } as const;
    const at = (stage: Stage, v: Parameters<typeof screenFor>[1] = visit) => screenFor(fakeView({ stage }), v);
    expect(at("planning")).toBe("review");
    expect(at("applying")).toBe("deploy");
    expect(at("finishing", null)).toBe("finish");
    expect(at("finishing")).toBe("address");
    expect(at("removing")).toBe("removing");
    expect(at("review", null)).toBe("review");
    expect(at("review")).toBe("address");
    expect(at("ready")).toBe("address");
    expect(at("ready", null)).toBe("manage");
    expect(at("failed", null)).toBe("failed");
  });

  it("leaves only connecting open after a delete that stopped", () => {
    const view = fakeView({ stage: "failed", hasResources: true, removalFailed: true });
    const off = fakeView({ stage: "off", off: "off", target: "aws" });
    expect([screenFor(off, null), screenFor(off, { step: "server" }), screenFor(off, { step: "connect" })]).toEqual(["off", "off", "connect"]);
    expect(screenFor(fakeView({ stage: "off", off: "off" }), { step: "server" })).toBe("server");
    expect(screenFor(view, { step: "review" })).toBe("failed");
    expect(screenFor(view, { step: "address" })).toBe("failed");
    expect(screenFor(view, { step: "connect", then: null })).toBe("connect");
    expect(railStep(view, "failed")).toBeNull();
  });

  it("checks numbers only where they are asked for", () => {
    const input = (diskGb: number) => ({ ...fakeView().settings, diskGb });
    for (const good of [10, 20, 1000]) expect(numberErrors("aws", input(good))).toEqual({});
    for (const bad of [Number.NaN, 0, 9, 1001, 20.5, Infinity]) expect(Object.keys(numberErrors("aws", input(bad)))).toEqual(["diskGb"]);
    expect(numberErrors("server", input(Number.NaN))).toEqual({});
  });

  it("never sends a saved secret on to another provider", () => {
    const signIn = { kind: "oidc", issuer: "https://id.example.com", clientId: "a", name: "Team" } as const;
    const base = fakeView();
    const view = { ...base, hasClientSecret: true, settings: { ...base.settings, signIn } };
    const sent = (change: Partial<SettingsInput>, v: DeploymentView = view) => withClientSecret(v, { ...v.settings, ...change }).clientSecret;
    expect(sent({})).toBeUndefined();
    expect(sent({ signIn: { ...signIn, name: "Other", clientId: " a " } })).toBeUndefined();
    expect(sent({ signIn: { ...signIn, issuer: "https://login.example.com" } })).toBe("");
    expect(sent({ signIn: { ...signIn, clientId: "b" }, clientSecret: "new" })).toBe("new");
    expect(sent({ signIn: { kind: "builtin" } })).toBeUndefined();
    expect(sent({ signIn }, { ...view, settings: { ...view.settings, signIn: { kind: "builtin" } } })).toBe("");
    expect(sent({ signIn: { ...signIn, clientId: "b" } }, { ...view, hasClientSecret: false })).toBeUndefined();
    const workos = { kind: "workos", clientId: "a", organizationId: "", joinRole: "commenter", authkitDomain: "", name: "" } as const;
    expect(sent({ signIn: workos })).toBe("");
    const onWorkos = { ...view, settings: { ...view.settings, signIn: workos } };
    expect(sent({ signIn: { ...workos, organizationId: "org_x" } }, onWorkos)).toBeUndefined();
    expect(sent({ signIn: { ...workos, clientId: "b" } }, onWorkos)).toBe("");
    expect(sent({ signIn }, onWorkos)).toBe("");
  });

  it("resumes a draft at its first missing part", () => {
    const base = fakeView();
    const with_ = (change: Partial<DeploymentView>) => firstIncomplete({ ...base, ...change });
    expect(with_({})).toBe("connect");
    expect(with_({ credentials: "session" })).toBe("address");
    const settings = { ...base.settings, domain: "docs.example.com" };
    expect(with_({ credentials: "session", settings })).toBe("server");
    expect(with_({ credentials: "session", settings, target: "server" })).toBe("review");
  });

  it("marks a failure on the step it happened in", () => {
    expect(railStep(fakeView({ stage: "failed" }), "failed")).toBe("review");
    expect(railStep(fakeView({ stage: "failed", hasResources: true }), "failed")).toBe("deploy");
  });

  it("finds the earliest step with an error and keeps errors no screen shows", () => {
    expect(sortErrors(fakeView({ target: "aws" }), { image: "a", region: "b" })).toEqual({ step: "server", unknown: [] });
    expect(sortErrors(fakeView({ target: "server" }), { region: "hidden", image: "a" })).toEqual({ step: "signin", unknown: ["hidden"] });
    expect(sortErrors(fakeView({ target: "aws" }), { other: "x" })).toEqual({ step: null, unknown: ["x"] });
  });

  it("cleans a pasted address", () => {
    expect(cleanDomain(" https://Docs.Example.com/start?x=1 ")).toBe("docs.example.com");
    expect(cleanDomain("docs.example.com.")).toBe("docs.example.com");
  });

  it("matches a domain to its longest hosted zone by name, not by id", () => {
    const zones = [zone("example.com", "Z1"), zone("team.example.com.", "Z2")];
    expect(matchZone("docs.team.example.com", zones)?.value).toBe("Z2");
    expect(matchZone("example.com", zones)?.value).toBe("Z1");
    expect(matchZone("notexample.com", zones)).toBeNull();
    expect(matchZone("", zones)).toBeNull();
  });

  it("offers only sizes that can build the release", () => {
    expect(usableSizes(options.sizes, { kind: "release" }, 4).map((s) => s.value)).toEqual(["medium"]);
    expect(usableSizes(options.sizes, { kind: "custom", image: "x" }, 4)).toHaveLength(2);
  });

  it("fills blanks from the defaults, keeps edits, and never picks a size that is too small", () => {
    const small = fakeView();
    expect(mergeSettings(small, {}, options).size).toBe("small");
    const view = { ...small, about: { ...small.about, memoryGb: 4 } };
    const merged = (edits: Partial<SettingsInput>, v = view) => mergeSettings(v, edits, options);
    expect(merged({})).toMatchObject({ region: "west", size: "medium" });
    expect(merged({ region: "east" }).region).toBe("east");
    expect(merged({ image: { kind: "custom", image: "x" } }).size).toBe("small");
    const running = { ...view, hasResources: true, settings: { ...view.settings, region: "gone", size: "gone" } };
    expect(merged({}, running)).toMatchObject({ region: "gone", size: "gone" });
    expect(mergeSettings(view, {}, null).region).toBe("");
  });
});
