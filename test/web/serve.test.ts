import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { text } from "node:stream/consumers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createFakeApi, fakeBackup, fakeView } from "../../src/renderer/fake-api";
import type { Manager } from "../../src/main/manager";
import type { DeploymentView } from "../../src/shared/contract";
import type { Me, People, ServerEvent } from "../../src/shared/server-contract";
import { createAskServer } from "../../src/move/client";
import { readCode, sealFor, talkKey, type Ask, type MoveCode } from "../../src/move/seal";
import { record } from "../main/fakes";
import { deployed } from "../move/helpers";
import { readConfig } from "../../src/web/config";
import { Person } from "../helpers/person";
import { startFakeOidcIssuer } from "../helpers/fake-oidc-issuer";
import { serve, type ManagerParts, type Running } from "../../src/web/serve";

let sent: string[];
const PASSWORD = "a long enough example";
let dir: string;
let lines: string[];
let running: Running | null;
let parts: ManagerParts;
let calls: [string, unknown[]][];
let views: DeploymentView[];
let finish: Manager["finishDraftmesh"];

/** A manager that only remembers what it was asked. */
function fakeManager(given: ManagerParts): Manager {
  parts = given;
  const own: Partial<Manager> = {
    list: async () => views,
    openSetupLink: async () => {
      await given.openExternal("https://docs.example.com/auth/setup?token=example");
      return { ok: true, value: null };
    },
    shutdown: async () => undefined,
    received: async () => false,
    finishDraftmesh: (...args) => finish(...args),
    takeBackup: async (file) => {
      sent.push(await text(file));
      return { ok: true, value: fakeBackup() };
    },
  };
  const rest = createFakeApi() as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  return new Proxy(own, {
    // The one call that answers at once.
    get: (target, name: string) => name === "critical" ? () => false
      : name === "backupFile" ? (id: string) => (id === "b1" ? { name: "docs.example.com-2026-01-15.tar.gz", bytes: 9, open: () => Readable.from(["the ", "bytes"]) } : null) : async (...args: unknown[]) => {
      calls.push([name, args]);
      return ((target as typeof rest)[name] ?? (async () => ({ ok: true, value: null })))(...args);
    },
  }) as Manager;
}

async function start(env: Record<string, string> = {}): Promise<string> {
  mkdirSync(join(dir, "web"), { recursive: true });
  writeFileSync(join(dir, "web/index.html"), "<title>pages</title>");
  running = await serve(readConfig({ DRAFTMESH_PORT: "0", DRAFTMESH_DEPLOYER_DATA: join(dir, "data"), ...env }, dir), {
    buildManager: fakeManager, assetsDir: join(dir, "web"), log: (line) => lines.push(line),
  });
  return running.origin;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "deployer-serve-"));
  [lines, sent, running, calls, views] = [[], [], null, [], [fakeView({ id: "d1", settings: { ...fakeView().settings, domain: "docs.example.com" } })]];
});
afterEach(async () => {
  await running?.close();
  rmSync(dir, { recursive: true, force: true });
});

const account = (name: string) => ({ email: `${name}@example.com`, displayName: name, password: PASSWORD, confirm: PASSWORD });
async function owner(origin: string): Promise<Person> {
  const person = new Person(origin);
  const link = lines.find((line) => line.includes("/auth/setup?token="))!;
  expect((await person.submit(link, account("ada"))).status).toBe(303);
  expect((await person.setUpAuthenticator()).status).toBe(200);
  return person;
}
async function invited(origin: string, by: Person): Promise<Person> {
  const { value } = await by.post("admin/invite", ["bo@example.com"]);
  const person = new Person(origin);
  expect((await person.submit(value.value.link, account("bo"))).status).toBe(303);
  expect((await person.setUpAuthenticator()).status).toBe(200);
  return person;
}

describe("a Deployer server", () => {
  it("prints what a Deployer that set it up looks for, and lets nobody in before", async () => {
    const origin = await start();
    expect(lines.findIndex((l) => l.startsWith(`${origin}/auth/setup?token=`))).toBeGreaterThan(-1);
    expect(lines.at(-1)).toBe(`DraftMesh is running at ${origin}`);
    const stranger = new Person(origin);
    expect((await stranger.fetch("/v1/health")).status).toBe(200);
    expect((await stranger.fetch("/")).headers.get("location")).toBe("/auth/setup");
    expect(await stranger.post("call/list")).toMatchObject({ status: 401, error: "signed_out" });
    expect(await stranger.post("admin/me")).toMatchObject({ status: 401 });
    expect((await stranger.fetch("/api/events")).status).toBe(401);
    expect(calls.filter(([name]) => name !== "list")).toEqual([]);
  });

  it("lets the owner in, and passes checked calls on", async () => {
    const origin = await start();
    const ada = await owner(origin);
    const page = await ada.fetch("/");
    expect(await page.text()).toContain("pages");
    expect(page.headers.get("content-security-policy")).toContain("connect-src 'self'");
    // The sign-out form needs its Origin.
    expect(page.headers.get("referrer-policy")).toBe("same-origin");
    expect((await ada.post("admin/me")).value).toMatchObject({ email: "ada@example.com", access: "owner" } satisfies Partial<Me>);
    expect((await ada.post("call/list")).value).toHaveLength(1);
    expect((await ada.post("call/plan", ["d1"])).value).toEqual({ ok: true, value: null });
    // An argument that was left out.
    await ada.post("call/create", ["aws", null]);
    expect(calls.filter(([name]) => name !== "list")).toEqual([["plan", ["d1", undefined]], ["create", ["aws", undefined, undefined, undefined, undefined, undefined]]]);
    expect((await ada.post("call/plan", ["../../etc"])).value.ok).toBe(false);
    for (const name of ["shutdown", "revealFolder", "copyText", "constructor", "list/x"]) expect((await ada.post(`call/${name}`, ["d1"])).status).toBe(404);
    expect(calls).toHaveLength(4);
  });

  it("takes the label off a deployment again", async () => {
    const ada = await owner(await start());
    for (const label of ["production", null]) expect((await ada.post("call/setEnvironment", ["d1", label])).value).toEqual({ ok: true, value: null });
    expect(calls.filter(([name]) => name === "setEnvironment")).toEqual([["setEnvironment", ["d1", "production"]], ["setEnvironment", ["d1", null]]]);
  });

  it("refuses other sites, other names and other methods", async () => {
    const origin = await start();
    const ada = await owner(origin);
    expect((await ada.post("call/plan", ["d1"], { origin: "https://evil.example.com" })).status).toBe(403);
    expect((await ada.fetch("/api/call/plan", { method: "DELETE" })).status).toBe(403);
    expect((await ada.fetch("/api/call/plan", { method: "POST", body: "args=d1", headers: { "content-type": "text/plain" } })).status).toBe(415);
    const status = await new Promise((resolve, reject) => {
      request(`${origin}/`, { headers: { host: "evil.example.com" } }, (res) => { res.resume(); resolve(res.statusCode); }).on("error", reject).end();
    });
    expect(status).toBe(421);
    expect(calls.map(([name]) => name)).not.toContain("plan");
  });

  it("opens only to the networks it was given", async () => {
    const origin = await start({ DRAFTMESH_DEPLOYER_ALLOWED_NETWORKS: "203.0.113.0/24", DRAFTMESH_TRUSTED_PROXY: "true" });
    const from = async (path: string, address?: string) => (await fetch(origin + path, { redirect: "manual", headers: address ? { "x-forwarded-for": address } : {} })).status;
    expect(await from("/auth/login", "203.0.113.5")).not.toBe(403);
    expect(await from("/auth/login", "198.51.100.5")).toBe(403);
    expect(await from("/auth/login", "203.0.113.5, 198.51.100.5")).toBe(403);
    expect(await from("/", undefined)).toBe(403);
    expect(await from("/v1/health", "198.51.100.5")).toBe(200);
  });

  it("refuses everyone when a proxy it was not told about hides who they are", async () => {
    const origin = await start({ DRAFTMESH_DEPLOYER_ALLOWED_NETWORKS: "127.0.0.0/8" });
    const from = async (headers: Record<string, string>) => (await fetch(`${origin}/auth/login`, { redirect: "manual", headers })).status;
    expect(await from({})).not.toBe(403);
    expect(await from({ "x-forwarded-for": "198.51.100.5" })).toBe(403);
    expect(lines.join("\n")).toContain("DRAFTMESH_TRUSTED_PROXY");
  });

  it("invites administrators, who cannot decide about others, and takes access away at once", async () => {
    const origin = await start();
    const ada = await owner(origin);
    expect((await ada.post("admin/invite", [""])).value).toMatchObject({ ok: false, fields: { email: expect.any(String) } });
    const bo = await invited(origin, ada);
    expect((await bo.post("admin/me")).value.access).toBe("admin");
    expect((await bo.post("call/list")).status).toBe(200);
    expect((await bo.post("admin/people")).value).toMatchObject({ ok: false });
    expect((await bo.post("admin/invite", ["cy@example.com"])).value).toMatchObject({ ok: false });

    const { people, invites } = (await ada.post("admin/people")).value as People;
    expect(people.map((p) => p.access)).toEqual(["owner", "admin"]);
    expect(invites).toEqual([]);
    const [me, him] = people;
    expect((await ada.post("admin/setAccess", [me!.id, "admin"])).value).toMatchObject({ ok: false, error: { title: "This is the only owner." } });
    const events = await bo.fetch("/api/events");
    expect((await ada.post("admin/setAccess", [him!.id, "off"])).value).toEqual({ ok: true, value: null });
    await events.text(); // Ends, because the server ended it.
    expect((await bo.post("call/list")).status).toBe(401);
    expect((await ada.post("admin/setAccess", [him!.id, "everything"])).status).toBe(500);
  });

  it("signs people in through the organization's provider, by invitation only", async () => {
    const idp = await startFakeOidcIssuer();
    try {
      const origin = await start({
        DRAFTMESH_AUTH_PROVIDER: "oidc", DRAFTMESH_OIDC_ISSUER: idp.issuer, DRAFTMESH_OIDC_CLIENT_ID: idp.clientId,
        DRAFTMESH_OIDC_CLIENT_SECRET: idp.clientSecret!, DRAFTMESH_OIDC_NAME: "Example",
      });
      const signIn = async (name: string, path: string): Promise<Person> => {
        const person = new Person(origin);
        idp.setUser({ sub: name, email: `${name}@example.com`, emailVerified: true, name });
        let at = await person.fetch(path);
        for (let i = 0; i < 6 && at.headers.get("location"); i += 1) {
          const next = new URL(at.headers.get("location")!, origin);
          at = next.origin === origin ? await person.fetch(next.href) : await fetch(next, { redirect: "manual" });
        }
        return person;
      };
      const ada = await signIn("ada", `${lines.find((line) => line.includes("/auth/setup?token="))!}&continue=1`);
      expect((await ada.post("admin/me")).value).toMatchObject({ email: "ada@example.com", access: "owner" });
      const stranger = await signIn("eve", "/auth/login");
      expect((await stranger.post("call/list")).status).toBe(401);
      const { value } = await ada.post("admin/invite", ["bo@example.com"]);
      const bo = await signIn("bo", `${value.value.link}&continue=1`);
      expect((await bo.post("admin/me")).value).toMatchObject({ email: "bo@example.com", access: "admin" });
    } finally {
      await idp.close();
    }
  });

  it("tells every open page about changes", async () => {
    const origin = await start();
    const ada = await owner(origin);
    const response = await ada.fetch("/api/events");
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    const next = async (): Promise<ServerEvent> => JSON.parse((await reader.read()).value!.replace(/^data: /, "")) as ServerEvent;
    expect(await next()).toMatchObject({ type: "snapshot", views: [{ id: "d1" }] });
    parts.onChange({ ...views[0]!, stage: "ready" });
    expect(await next()).toMatchObject({ type: "changed", view: { id: "d1", stage: "ready" } });
    parts.onRemoved("d1");
    expect(await next()).toEqual({ type: "removed", id: "d1" });
    await reader.cancel();
  });

  it("opens a setup link once, for the person who asked", async () => {
    const origin = await start();
    const ada = await owner(origin);
    const bo = await invited(origin, ada);
    const { value, open } = await ada.post("call/openSetupLink", ["d1"]);
    expect(value).toEqual({ ok: true, value: null });
    expect(open).toMatch(/^\/open\/[0-9a-f-]+$/);
    expect((await bo.fetch(open!)).status).toBe(404);
    expect((await ada.fetch(open!)).headers.get("location")).toBe("https://docs.example.com/auth/setup?token=example");
    expect((await ada.fetch(open!)).status).toBe(404);
  });

  it("brings a sign-in to DraftMesh back to the person who started it, and to nobody else", async () => {
    const finished: [string, string | null][] = [];
    finish = async (person, answer) => {
      finished.push([person, answer.get("code")]);
      return { ok: answer.get("code") === "right", title: "Title", message: "<b>Message</b>", address: "https://docs.example.com" };
    };
    const origin = await start();
    const ada = await owner(origin);
    const path = "/draftmesh/callback?state=s&code=right";
    expect(parts.draftmesh!.callback!()).toBe(`${origin}/draftmesh/callback`);
    expect(() => parts.draftmesh!.person()).toThrow();
    expect((await new Person(origin).fetch(path)).status).toBe(403);
    expect(finished).toEqual([]);
    const page = await ada.fetch(path);
    expect([page.status, await page.text()]).toEqual([200, expect.stringContaining("&lt;b&gt;Message")]);
    expect((await ada.fetch("/draftmesh/callback?code=wrong")).status).toBe(400);
    const { value: me } = await ada.post("admin/me");
    expect(finished).toEqual([[me.id, "right"], [me.id, "wrong"]]);
    const { value: log } = await ada.post("admin/activity");
    expect(log.filter((entry: { action: string }) => entry.action === "connectDraftmesh").map(({ about, ok }: { about: string; ok: boolean }) => [about, ok])).toEqual(expect.arrayContaining([["https://docs.example.com", true], ["https://docs.example.com", false]]));
    expect(JSON.stringify(log)).not.toContain("right");
  });

  it("takes the pictures of the documentation, and nothing else that large", async () => {
    const ada = await owner(await start());
    const png = "A".repeat(2 * 1024 * 1024);
    expect((await ada.post("call/saveToDraftmesh", [[{ name: "overview.png", png }], { create: "Our deployments" }])).value.ok).toBe(true);
    expect((await ada.post("call/saveToDraftmesh", [[{ name: "../overview.png", png }]])).value.ok).toBe(false);
    expect((await ada.post("call/plan", [png])).status).toBe(413);
  });

  it("gives out backups and takes them in, for those who may deploy", async () => {
    const origin = await start();
    const upload = (by: Person, headers: Record<string, string> = {}) => by.fetch("/api/backups", { method: "POST", body: "y".repeat(3_000_000), headers: { "content-type": "application/gzip", ...headers } });
    const stranger = new Person(origin);
    expect((await stranger.fetch("/api/backups/b1")).status).toBe(403);
    expect((await upload(stranger)).status).toBe(401);
    const ada = await owner(origin);
    const file = await ada.fetch("/api/backups/b1");
    expect(file.headers.get("content-disposition")).toBe('attachment; filename="docs.example.com-2026-01-15.tar.gz"');
    expect(file.headers.get("content-length")).toBe("9");
    expect(await file.text()).toBe("the bytes");
    expect((await ada.fetch("/api/backups/b2")).status).toBe(404);
    expect((await upload(ada, { origin: "https://evil.example.com" })).status).toBe(403);
    expect(sent).toEqual([]);
    expect(await (await upload(ada)).json()).toMatchObject({ value: { ok: true, value: { id: "b1" } } });
    expect(sent.map((s) => s.length)).toEqual([3_000_000]);
    for (const name of ["saveBackup", "addBackup"]) expect((await ada.post(`call/${name}`, ["b1"])).status).toBe(404);
    const { value } = await ada.post("admin/activity");
    expect(value.map(({ action, about }: { action: string; about: string | null }) => [action, about])).toEqual(expect.arrayContaining([["saveBackup", "docs.example.com-2026-01-15.tar.gz"], ["addBackup", null]]));
  });

  it("writes down who did what, and never the credentials", async () => {
    const origin = await start();
    const ada = await owner(origin);
    const token = ["dop", "v1", "example"].join("_");
    await ada.post("call/connect", ["d1", { target: "digitalocean", token }, true]);
    for (const look of ["list", "products", "listedProducts"]) await ada.post(`call/${look}`);
    const file = readFileSync(join(dir, "data/activity.log"), "utf8");
    const entry = { at: expect.any(String), who: "ada@example.com", about: null, ok: true, from: "127.0.0.1" };
    expect(file.trim().split("\n").map((l) => JSON.parse(l))).toEqual([
      { ...entry, action: "createOwner" }, { ...entry, action: "setUpAuthenticator" }, { ...entry, action: "connect", about: "docs.example.com" },
    ]);
    expect((await ada.post("admin/activity")).value).toHaveLength(3);
    for (const secret of [token, PASSWORD, ada.secret, ada.recovery[0]!]) expect(file + lines.join("\n")).not.toContain(secret);
  });

  it("lets only owners update it, and starts no change to a server meanwhile", async () => {
    const [updates, commit] = [join(dir, "update"), "b".repeat(40)];
    for (const name of ["ask", "status"]) mkdirSync(join(updates, name), { recursive: true });
    writeFileSync(join(updates, "status/status.json"), JSON.stringify({ format: 1, repository: "https://github.com/GordoLabs/gordolabs-deployer", branch: "main", commit: "a".repeat(40), newest: commit }));
    const origin = await start({ DRAFTMESH_DEPLOYER_UPDATES: updates });
    const ada = await owner(origin);
    const bo = await invited(origin, ada);
    for (const call of ["updates", "checkUpdates", "updateDeployer"]) expect((await bo.post(`admin/${call}`, [commit])).value.ok).toBe(false);
    expect((await ada.post("admin/updates")).value.value).toMatchObject({ newest: commit, state: "idle" });
    expect((await ada.post("call/apply", ["d1"])).value).toEqual({ ok: true, value: null });
    expect((await ada.post("admin/updateDeployer", [commit])).value).toEqual({ ok: true, value: null });
    expect(readFileSync(join(updates, "ask/request"), "utf8")).toContain(commit);
    expect((await ada.post("call/apply", ["d1"])).value).toMatchObject({ ok: false, error: { title: "The Deployer is being updated." } });
    expect((await ada.post("call/list")).status).toBe(200);
    expect(calls.filter(([name]) => name === "apply")).toHaveLength(1);
    expect((await ada.post("admin/activity")).value).toEqual(expect.arrayContaining([expect.objectContaining({ who: "ada@example.com", action: "updateDeployer", about: "bbbbbbb", ok: true })]));
  });

  it("gives its key to owners only, and knows when one has a copy", async () => {
    const origin = await start();
    const ada = await owner(origin);
    const bo = await invited(origin, ada);
    const saved = readFileSync(join(dir, "data/secret.key"), "utf8").trim();
    for (const name of ["copyKey", "confirmKey"]) {
      expect((await bo.post(`admin/${name}`, [saved])).value.ok).toBe(false);
      expect((await new Person(origin).post(`admin/${name}`, [saved])).status).toBe(401);
    }
    const copied = async () => (await ada.post("admin/security")).value.value.keyCopied;
    expect((await ada.post("admin/copyKey")).value).toEqual({ ok: true, value: { key: saved } });
    expect((await ada.post("admin/confirmKey", [Buffer.alloc(32).toString("base64")])).value).toMatchObject({ ok: false, fields: { key: expect.any(String) } });
    expect(await copied()).toBe(false);
    expect((await ada.post("admin/confirmKey", [` ${saved}\n`])).value).toEqual({ ok: true, value: null });
    expect(await copied()).toBe(true);
    expect(readFileSync(join(dir, "data/activity.log"), "utf8")).toContain('"action":"copyKey"');
    expect(readFileSync(join(dir, "data/activity.log"), "utf8") + lines.join("\n")).not.toContain(saved);
  });

  it("does not make a new key beside the records of an old one", async () => {
    await start();
    await running!.close();
    running = null;
    rmSync(join(dir, "data/secret.key"));
    await expect(start()).rejects.toThrow(/secret\.key is missing/);
    expect(existsSync(join(dir, "data/secret.key"))).toBe(false);
    await start({ DRAFTMESH_DEPLOYER_NEW_KEY: "true" });
  });

  it("holds an uploaded key file until the call that uses it", async () => {
    const origin = await start();
    const ada = await owner(origin);
    const { value } = await ada.post("call/pickFile", ["key.json", "{}"]);
    expect(value).toEqual({ ref: expect.any(String), name: "key.json" });
    expect(await parts.picker.read(value.ref)).toBe("{}");
  });

  it("speaks of the Deployer on its sign-in pages", async () => {
    const origin = await start();
    const ada = await owner(origin);
    const { value } = await ada.post("admin/invite", ["bo@example.com"]);
    const page = await (await new Person(origin).fetch(value.value.link)).text();
    expect(page).toContain("Join GordoLabs Deployer");
    expect(page).toContain("<title>GordoLabs</title>");
    expect(page).toContain("an administrator (can deploy");
    expect(page).not.toMatch(/editor|document/);
  });

  it("signs out", async () => {
    const origin = await start();
    const ada = await owner(origin);
    const csrf = ada.jar.get("dm_csrf")!;
    expect((await ada.fetch("/auth/logout", { method: "POST", body: new URLSearchParams({ csrf }) })).status).toBe(303);
    expect((await ada.post("call/list")).status).toBe(401);
  });
});

describe("a deployment that moves here", () => {
  const send = (code: MoveCode, ask: Ask, sealed?: Buffer) => createAskServer(fetch)({ to: code.origin, id: code.id, talk: talkKey(code) }, ask, sealed);

  it("is sent without a session, and waits for an owner", async () => {
    const origin = await start();
    const ada = await owner(origin);
    const bo = await invited(origin, ada);
    for (const [name, args] of [["arrivals", []], ["makeMoveCode", []], ["acceptMove", ["x"]], ["refuseMove", ["x"]]] as const) {
      expect((await bo.post(`admin/${name}`, [...args])).value).toMatchObject({ ok: false, error: { title: "Only an owner can do this." } });
    }
    const code = readCode((await ada.post("admin/makeMoveCode")).value.value.code)!;
    expect(code.origin).toBe(origin);
    expect(await send(code, "look")).toEqual({ state: "open" });
    const app = await deployed(join(dir, "app"), record());
    const parcel = { format: 1, record: record(), files: await app.pack("one"), secrets: {} };
    expect(await send(code, "send", sealFor(code, JSON.stringify(parcel)))).toEqual({ state: "waiting" });

    const { value } = (await ada.post("admin/arrivals")).value;
    expect(value).toMatchObject([{ id: code.id, domain: "docs.example.com" }]);
    expect(calls.map(([name]) => name)).not.toContain("receive");
    expect((await ada.post("admin/acceptMove", [code.id])).value).toEqual({ ok: true, value: { deployment: "one" } });
    expect(calls.find(([name]) => name === "receive")![1]).toEqual([parcel, code.id]);
    expect(await send(code, "look")).toEqual({ state: "accepted" });
    expect((await ada.post("admin/activity")).value.slice(0, 3).map((entry: { action: string; who: string; about: string }) => [entry.action, entry.who, entry.about])).toEqual([
      ["acceptMove", "ada@example.com", "docs.example.com"], ["receiveMove", "app", "docs.example.com"], ["makeMoveCode", "ada@example.com", null],
    ]);
    // Neither the code nor what came with it ends up in the log.
    for (const secret of [code.secret.toString("base64url"), "OPENSSH"]) expect(lines.join("\n")).not.toContain(secret);
  });

  it("says nothing to strangers, and reads nothing much from them", async () => {
    const origin = await start();
    const ask = async (path: string, body = "{}") => {
      const response = await fetch(`${origin}/api/move/${path}`, { method: "POST", body, headers: { "content-type": "application/json" } });
      return [response.status, await response.json()];
    };
    const unknown = [200, { answer: '{"state":"unknown"}' }];
    expect(await ask(`${"a".repeat(22)}/look`)).toEqual(unknown);
    expect(await ask(`${"a".repeat(22)}/send`, "not json")).toEqual(unknown);
    for (const path of ["", "x/look", `${"a".repeat(22)}/accept`, `${"a".repeat(22)}/look/x`]) expect((await ask(path))[0]).toBe(404);
    const ada = await owner(origin);
    const code = readCode((await ada.post("admin/makeMoveCode")).value.value.code)!;
    expect(await ask(`${code.id}/look`)).toEqual(unknown);
    expect((await ask(`${code.id}/look`, JSON.stringify({ x: "x".repeat(5000) })))[0]).toBe(413);
    // Still good for the one who has it.
    expect(await send(code, "look")).toEqual({ state: "open" });
    expect((await fetch(`${origin}/api/move/${code.id}/look`)).status).toBe(404);
  });

  it("comes only from the networks that may open the server", async () => {
    const origin = await start({ DRAFTMESH_DEPLOYER_ALLOWED_NETWORKS: "203.0.113.0/24" });
    expect((await fetch(`${origin}/api/move/${"a".repeat(22)}/look`, { method: "POST", body: "{}" })).status).toBe(403);
  });
});
