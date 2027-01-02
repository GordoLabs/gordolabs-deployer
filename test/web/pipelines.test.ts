import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Manager } from "../../src/main/manager";
import { createFakeApi, fakeView } from "../../src/renderer/fake-api";
import type { DeploymentView, UserError } from "../../src/shared/contract";
import { readConfig } from "../../src/web/config";
import { createPipelines, type PipelinesOptions } from "../../src/web/pipelines";
import { serve } from "../../src/web/serve";
import { Person } from "../helpers/person";

const COMMIT = "b".repeat(40);
type Look = Awaited<ReturnType<Manager["lookForUpdate"]>>;
type Update = Awaited<ReturnType<Manager["updateAfterChecks"]>>;

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "deployer-ci-")); });
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

function setup(view: Partial<DeploymentView> = { environment: "staging" }) {
  vi.useFakeTimers();
  const state = {
    views: [fakeView({ id: "d1", stage: "ready", hasResources: true, ...view }), fakeView({ id: "d2", stage: "ready", hasResources: true })],
    look: { ok: true, value: { checks: "passed", commit: COMMIT } } as Look,
    update: { ok: true, value: { state: "deploying", why: null } } as Update,
    held: null as UserError | null,
  };
  const calls: unknown[][] = [];
  const events: unknown[][] = [];
  const opts: PipelinesOptions = {
    path: join(dir, "ci-keys.json"), networks: [], publicOrigin: () => "https://deploy.example.com", log: () => undefined, now: Date.now, holds: () => state.held,
    manager: {
      list: async () => state.views,
      lookForUpdate: async (id) => (calls.push(["look", id]), state.look),
      updateAfterChecks: async (...args) => (calls.push(["update", ...args]), state.update),
    },
    onEvent: (...event) => void events.push(event),
  };
  const make = async (id = "d1"): Promise<string> => {
    const made = await pipelines.make(id, "ada@example.com");
    if (!made.ok) throw new Error(made.error.title);
    return made.value.key;
  };
  const last = async () => {
    const found = await pipelines.view("d1");
    return found.ok ? found.value : null;
  };
  const pipelines = createPipelines(opts);
  return { state, calls, events, opts, pipelines, make, last };
}

describe("the key of a CI server", () => {
  it("is kept only as a hash, and is good for its own deployment", async () => {
    const s = setup();
    const key = await s.make();
    expect(readFileSync(s.opts.path, "utf8")).not.toContain(key.slice(3));
    expect(s.pipelines.ask(`Bearer ${key}`)).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(s.calls).toEqual([["look", "d1"], ["update", "d1", COMMIT, "staging"]]);
    expect(await s.last()).toMatchObject({ alone: true, waiting: false, last: { state: "deploying", commit: COMMIT } });
    expect(s.events.map(([action]) => action)).toEqual(["askUpdate", "autoDeploy"]);
  });

  it("is refused when it is wrong, replaced, removed or of a deployment that is gone", async () => {
    const s = setup();
    const key = await s.make();
    for (const wrong of [undefined, "", key, `Basic ${key}`, `Bearer ${key}x`, `Bearer ci_${"a".repeat(43)}`]) expect(s.pipelines.ask(wrong)).toBe(false);
    const next = await s.make();
    expect(s.pipelines.ask(`Bearer ${key}`)).toBe(false);
    s.pipelines.remove("d1");
    expect(s.pipelines.ask(`Bearer ${next}`)).toBe(false);
    const other = await s.make("d2");
    s.pipelines.forget("d2");
    expect(s.pipelines.ask(`Bearer ${other}`)).toBe(false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.calls).toEqual([]);
  });

  it("never lets production deploy by itself, whatever its label says later", async () => {
    const s = setup({ environment: "production" });
    const key = await s.make();
    s.state.views = [fakeView({ id: "d1", stage: "ready", environment: "staging" })];
    s.pipelines.ask(`Bearer ${key}`);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(s.calls.at(-1)).toEqual(["update", "d1", COMMIT, null]);
    expect(await s.last()).toMatchObject({ alone: false });
  });

  it("is not made for a Deployer or an image of one's own", async () => {
    const s = setup({ product: "deployer" });
    expect((await s.pipelines.make("d1", "ada")).ok).toBe(false);
    expect((await s.pipelines.make("nothing", "ada")).ok).toBe(false);
  });
});

describe("waiting for the checks", () => {
  it("looks again until they pass", async () => {
    const s = setup();
    const key = await s.make();
    s.state.look = { ok: true, value: { checks: "running", commit: COMMIT } };
    s.pipelines.ask(`Bearer ${key}`);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.calls.every(([name]) => name === "look")).toBe(true);
    expect(await s.last()).toMatchObject({ waiting: true, last: null });
    s.state.look = { ok: true, value: { checks: "passed", commit: COMMIT } };
    await vi.advanceTimersByTimeAsync(120_000);
    expect(s.calls.filter(([name]) => name === "update")).toHaveLength(1);
    const looks = s.calls.length;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(s.calls).toHaveLength(looks);
  });

  it.each(["running", "none", "unreadable"] as const)("gives up after half an hour when they are %s", async (checks) => {
    const s = setup();
    const key = await s.make();
    s.state.look = { ok: true, value: { checks, commit: COMMIT } };
    s.pipelines.ask(`Bearer ${key}`);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(await s.last()).toMatchObject({ waiting: false, last: { state: "stopped" } });
    expect(s.calls.some(([name]) => name === "update")).toBe(false);
    // GitHub answers 60 requests an hour without a token, and a look takes three.
    expect(s.calls.length).toBeLessThanOrEqual(20);
    expect(s.events.at(-1)).toMatchObject(["autoStop", expect.any(String), false]);
  });

  it("stops at once when a check failed", async () => {
    const s = setup();
    const key = await s.make();
    s.state.look = { ok: true, value: { checks: "failed", commit: COMMIT } };
    s.pipelines.ask(`Bearer ${key}`);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await s.last()).toMatchObject({ waiting: false, last: { state: "stopped", why: expect.stringContaining("failed") } });
  });

  it("waits while the Deployer updates itself or the deployment is busy", async () => {
    const s = setup();
    const key = await s.make();
    s.state.held = { title: "The Deployer is being updated.", hint: "Later." };
    s.pipelines.ask(`Bearer ${key}`);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(s.calls.some(([name]) => name === "update")).toBe(false);
    s.state.held = null;
    s.state.update = { ok: true, value: { state: "later", why: null } };
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await s.last()).toMatchObject({ waiting: true });
  });

  it("does nothing once the key is gone", async () => {
    const s = setup();
    const key = await s.make();
    const { lookForUpdate } = s.opts.manager;
    s.opts.manager.lookForUpdate = async (id) => {
      s.pipelines.remove("d1");
      return lookForUpdate(id);
    };
    s.pipelines.ask(`Bearer ${key}`);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(s.calls).toEqual([["look", "d1"]]);
  });

  it("goes on with a later request and after a restart", async () => {
    const s = setup();
    const key = await s.make();
    let finish: (look: Look) => void = () => undefined;
    s.opts.manager.lookForUpdate = () => new Promise((resolve) => { finish = resolve; });
    s.pipelines.ask(`Bearer ${key}`);
    await vi.advanceTimersByTimeAsync(5_000);
    s.pipelines.ask(`Bearer ${key}`);
    finish({ ok: true, value: { checks: "current", commit: COMMIT } });
    await vi.advanceTimersByTimeAsync(0);
    expect(await s.last()).toMatchObject({ waiting: true });
    s.pipelines.close();
    s.opts.manager.lookForUpdate = async () => s.state.look;
    const again = createPipelines(s.opts);
    again.resume();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(s.calls.at(-1)).toEqual(["update", "d1", COMMIT, "staging"]);
    expect(again.ask(`Bearer ${key}`)).toBe(true);
    again.close();
  });
});

describe("the door for CI servers", () => {
  it("takes a request with a key, and nothing else", async () => {
    const lines: string[] = [];
    const calls: string[] = [];
    const rest = createFakeApi() as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const manager = new Proxy({}, {
      get: (_, name: string) => name === "critical" ? () => false : async (...args: unknown[]) => {
        calls.push(name);
        if (name === "list") return [fakeView({ id: "d1", stage: "ready", environment: "staging" })];
        return name === "shutdown" ? undefined : name === "lookForUpdate" ? { ok: true, value: { checks: "current", commit: null } } : rest[name]?.(...args);
      },
    }) as Manager;
    mkdirSync(join(dir, "web"));
    writeFileSync(join(dir, "web/index.html"), "<title>pages</title>");
    const running = await serve(readConfig({ DRAFTMESH_PORT: "0", DRAFTMESH_DEPLOYER_DATA: join(dir, "data") }, dir), { buildManager: () => manager, assetsDir: join(dir, "web"), log: (line) => lines.push(line) });
    try {
      const ada = new Person(running.origin);
      await ada.submit(lines.find((line) => line.includes("/auth/setup?token="))!, { email: "ada@example.com", displayName: "Ada", password: "a long enough example", confirm: "a long enough example" });
      await ada.setUpAuthenticator();
      const bo = new Person(running.origin);
      await bo.submit((await ada.post("admin/invite", ["bo@example.com"])).value.value.link, { email: "bo@example.com", displayName: "Bo", password: "a long enough example", confirm: "a long enough example" });
      await bo.setUpAuthenticator();

      // Administrators see it, and only an owner makes a key.
      expect((await bo.post("admin/autoUpdates", ["d1"])).value).toMatchObject({ ok: true, value: { key: null, address: `${running.origin}/ci/deploy` } });
      expect((await bo.post("admin/makeCiKey", ["d1"])).value.ok).toBe(false);
      expect((await bo.post("admin/removeCiKey", ["d1"])).value.ok).toBe(false);
      const { key } = (await ada.post("admin/makeCiKey", ["d1"])).value.value as { key: string };

      const ask = (headers: Record<string, string>, method = "POST") => fetch(`${running.origin}/ci/deploy`, { method, headers });
      const authorization = `Bearer ${key}`;
      expect((await ask({})).status).toBe(401);
      expect((await ask({ authorization: "Bearer wrong" })).status).toBe(401);
      expect((await ask({ authorization }, "GET")).status).toBe(405);
      expect((await ask({ authorization, origin: "https://elsewhere.example" })).status).toBe(403);
      // It opens nothing else.
      expect((await fetch(`${running.origin}/mcp`, { method: "POST", headers: { authorization } })).status).not.toBe(200);
      expect((await fetch(`${running.origin}/api/call/apply`, { method: "POST", headers: { authorization, origin: running.origin, "content-type": "application/json" }, body: JSON.stringify({ args: ["d1"] }) })).status).toBe(401);
      expect(calls).not.toContain("apply");
      const accepted = await ask({ authorization });
      expect(accepted.status).toBe(202);
      expect(await accepted.json()).toEqual({ accepted: true });
      expect(lines.join("\n")).not.toContain(key);
      const activity = (await ada.post("admin/activity", [])).value as { action: string; who: string }[];
      expect(activity.map(({ action }) => action)).toEqual(expect.arrayContaining(["askUpdate", "makeCiKey"]));
      expect(JSON.stringify(activity)).not.toContain(key);
    } finally {
      await running.close();
    }
  });
});
