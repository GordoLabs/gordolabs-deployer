import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Manager } from "../../src/main/manager";
import type { People, Security } from "../../src/shared/server-contract";
import { readConfig } from "../../src/web/config";
import { serve, type Running } from "../../src/web/serve";
import { Person } from "../helpers/person";

const PASSWORD = "a long enough example";
const OTHER = "another long example";
let dir: string;
let lines: string[];
let running: Running | null;
/** How far the server's clock is ahead. */
let ahead: number;

async function start(env: Record<string, string> = {}): Promise<string> {
  mkdirSync(join(dir, "web"), { recursive: true });
  writeFileSync(join(dir, "web/index.html"), "<title>pages</title>");
  const manager = { list: async () => [], critical: () => false, shutdown: async () => undefined } as Partial<Manager> as Manager;
  running = await serve(readConfig({ DRAFTMESH_PORT: "0", DRAFTMESH_DEPLOYER_DATA: join(dir, "data"), ...env }, dir), {
    buildManager: () => manager, assetsDir: join(dir, "web"), log: (line) => lines.push(line), now: () => Date.now() + ahead,
  });
  return running.origin;
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "deployer-sign-in-"));
  [lines, running, ahead] = [[], null, 0];
});
afterEach(async () => {
  await running?.close();
  rmSync(dir, { recursive: true, force: true });
});

const account = (name: string) => ({ email: `${name}@example.com`, displayName: name, password: PASSWORD, confirm: PASSWORD });
async function owner(origin: string): Promise<Person> {
  const person = new Person(origin);
  await person.submit(lines.find((line) => line.includes("/auth/setup?token="))!, account("ada"));
  await person.setUpAuthenticator();
  return person;
}
async function invited(origin: string, by: Person, name = "bo"): Promise<Person> {
  const person = new Person(origin);
  await person.submit((await by.post("admin/invite", [`${name}@example.com`])).value.value.link, account(name));
  await person.setUpAuthenticator();
  return person;
}
/** A new browser that gave the password, and nothing else yet. */
async function halfway(origin: string, name = "ada", password = PASSWORD): Promise<Person> {
  const person = new Person(origin);
  expect((await person.submit("/auth/login", { email: `${name}@example.com`, password })).status).toBe(303);
  return person;
}
const isIn = async (person: Person): Promise<boolean> => (await person.post("call/list")).status === 200;
const activity = (): { action: string; who: string; ok: boolean }[] =>
  readFileSync(join(dir, "data/activity.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line));

describe("signing in to a Deployer server with a password", () => {
  it("gives a new account nothing until it has an authenticator", async () => {
    const origin = await start();
    const ada = new Person(origin);
    await ada.submit(lines.find((line) => line.includes("/auth/setup?token="))!, account("ada"));
    expect(await isIn(ada)).toBe(false);
    expect((await ada.post("admin/me")).status).toBe(401);
    expect((await ada.fetch("/api/events")).status).toBe(401);
    expect((await ada.fetch("/")).headers.get("location")).toBe("/auth/authenticator");
    expect((await ada.fetch("/auth/code")).headers.get("location")).toBe("/auth/authenticator");
    expect((await ada.submit("/auth/authenticator", { code: "000000" })).status).toBe(401);
    expect(await isIn(ada)).toBe(false);
    expect(await (await ada.setUpAuthenticator()).text()).toContain("not shown again");
    expect(ada.recovery).toHaveLength(10);
    expect(await isIn(ada)).toBe(true);
  });

  it("asks for a code each time, takes each code once, and never shows the key again", async () => {
    const origin = await start();
    const ada = await owner(origin);
    const again = await halfway(origin);
    expect(await isIn(again)).toBe(false);
    expect((await again.fetch("/")).headers.get("location")).toBe("/auth/code");
    // Somebody with only the password can't put an authenticator of their own in place.
    expect((await again.fetch("/auth/authenticator")).headers.get("location")).toBe("/auth/code");
    expect((await again.fetch("/auth/password")).headers.get("location")).toBe("/");
    expect((await again.submit("/auth/code", { code: ada.code() })).status).toBe(401);
    expect(await isIn(again)).toBe(false);
    expect((await again.submit("/auth/code", { code: ada.code(1) })).status).toBe(303);
    expect(await isIn(again)).toBe(true);
    expect(activity().map(({ action, ok }) => [action, ok])).toEqual([["createOwner", true], ["setUpAuthenticator", true], ["enterCode", false], ["signIn", true]]);
  });

  it("needs the form's own token", async () => {
    const origin = await start();
    const ada = await owner(origin);
    const again = await halfway(origin);
    expect((await again.fetch("/auth/code", { method: "POST", body: new URLSearchParams({ code: ada.code(1), csrf: "x" }) })).status).toBe(403);
    expect(await isIn(again)).toBe(false);
  });

  it("stops guesses at the code, also from a new sign-in, and lets a recovery code past once", async () => {
    const origin = await start();
    const ada = await owner(origin);
    const thief = await halfway(origin);
    for (let i = 0; i < 5; i += 1) expect((await thief.submit("/auth/code", { code: "000000" })).status).toBe(401);
    expect((await thief.submit("/auth/code", { code: ada.code(1) })).status).toBe(429);
    const other = await halfway(origin);
    expect((await other.submit("/auth/code", { code: ada.code(1) })).status).toBe(429);
    const code = ada.recovery[3]!;
    expect((await other.submit("/auth/code", { code: code.toLowerCase().replaceAll("-", " ") })).status).toBe(303);
    expect(await isIn(other)).toBe(true);
    const third = await halfway(origin);
    expect((await third.submit("/auth/code", { code })).status).toBe(401);
    expect(await isIn(ada)).toBe(true);
  });

  it("keeps the key encrypted and the recovery codes hashed", async () => {
    const origin = await start();
    const ada = await owner(origin);
    await running!.close();
    running = null;
    const stored = readFileSync(join(dir, "data/meta.db"), "latin1");
    expect(stored).toContain("deployer-second-step");
    for (const secret of [ada.secret, ada.recovery[0]!, ada.recovery[0]!.replaceAll("-", "")]) expect(stored).not.toContain(secret);
  });

  it("ends a session nobody uses, though its page is open, and every session after a while", async () => {
    const origin = await start({ DRAFTMESH_DEPLOYER_IDLE_MINUTES: "30", DRAFTMESH_DEPLOYER_SESSION_HOURS: "2" });
    const ada = await owner(origin);
    for (const minutes of [25, 50, 75, 100, 115]) {
      ahead = minutes * 60_000;
      expect(await isIn(ada)).toBe(true);
    }
    ahead = 121 * 60_000;
    expect(await isIn(ada)).toBe(false);

    ahead = 0;
    const idle = await halfway(origin);
    await idle.submit("/auth/code", { code: ada.code(1) });
    expect(await isIn(idle)).toBe(true);
    for (const minutes of [10, 20, 29]) {
      ahead = minutes * 60_000;
      expect((await idle.post("admin/me")).status).toBe(200);
      const events = await idle.fetch("/api/events");
      expect(events.status).toBe(200);
      await events.body!.cancel();
    }
    ahead = 31 * 60_000;
    expect(await isIn(idle)).toBe(false);
  });

  it("lets people change their password and authenticator, with both of the old ones", async () => {
    const origin = await start();
    const ada = await owner(origin);
    const change = { password: OTHER, confirm: OTHER };
    expect((await ada.submit("/auth/password", { ...change, current: "wrong password", code: ada.code(1) })).status).toBe(401);
    expect((await ada.submit("/auth/password", { ...change, current: PASSWORD, code: "000000" })).status).toBe(401);
    expect((await ada.submit("/auth/password", { password: "", confirm: "", current: PASSWORD, code: ada.recovery[0]! })).status).toBe(400);
    expect(await isIn(ada)).toBe(true);
    const old = new Map(ada.jar);
    expect((await ada.submit("/auth/password", { ...change, renew: "1", current: PASSWORD, code: ada.recovery[0]! })).status).toBe(303);
    ada.jar.clear();
    for (const [name, value] of old) ada.jar.set(name, value);
    expect(await isIn(ada)).toBe(false);
    expect((await new Person(origin).submit("/auth/login", { email: "ada@example.com", password: PASSWORD })).status).toBe(401);
    const again = await halfway(origin, "ada", OTHER);
    expect((await again.fetch("/")).headers.get("location")).toBe("/auth/authenticator");
  });

  it("lets an owner reset someone else's sign-in, with a link that works once", async () => {
    const origin = await start();
    const ada = await owner(origin);
    const bo = await invited(origin, ada);
    const { people } = (await ada.post("admin/people")).value as People;
    const [me, him] = people;
    expect(him).toMatchObject({ password: true, secondStep: true });
    expect((await bo.post("admin/resetSignIn", [me!.id])).value).toMatchObject({ ok: false });
    expect((await ada.post("admin/resetSignIn", [me!.id])).value).toMatchObject({ ok: false });
    expect(await isIn(ada)).toBe(true);

    const { link } = (await ada.post("admin/resetSignIn", [him!.id])).value.value;
    expect(await isIn(bo)).toBe(false);
    expect((await new Person(origin).submit("/auth/login", { email: "bo@example.com", password: PASSWORD })).status).toBe(401);
    const visitor = new Person(origin);
    expect((await visitor.fetch(`${link}x`)).status).toBe(410);
    expect((await visitor.submit(link, { password: OTHER, confirm: "different one" })).status).toBe(400);
    expect((await visitor.submit(link, { password: OTHER, confirm: OTHER })).headers.get("location")).toBe("/auth/login");
    expect((await visitor.fetch(link)).status).toBe(410);
    const again = await halfway(origin, "bo", OTHER);
    expect(await isIn(again)).toBe(false);
    await again.setUpAuthenticator();
    expect(await isIn(again)).toBe(true);
    expect(lines.join("\n") + JSON.stringify(activity())).not.toContain(link);
  });

  it("does not let a reset link outlive a day, or the person's access", async () => {
    const origin = await start();
    const ada = await owner(origin);
    await invited(origin, ada);
    const him = ((await ada.post("admin/people")).value as People).people[1]!;
    const { link } = (await ada.post("admin/resetSignIn", [him.id])).value.value;
    const visitor = new Person(origin);
    expect((await visitor.fetch(link)).status).toBe(200);
    await ada.post("admin/setAccess", [him.id, "off"]);
    expect((await visitor.fetch(link)).status).toBe(410);
    await ada.post("admin/setAccess", [him.id, "admin"]);
    ahead = 25 * 60 * 60_000;
    expect((await visitor.fetch(link)).status).toBe(410);
  });

  it("helps the only owner back in from the server's own settings, and changes nothing before that", async () => {
    const ada = await owner(await start());
    await running!.close();
    const origin = await start({ DRAFTMESH_DEPLOYER_RESET_SIGN_IN: "ada@example.com" });
    const link = lines.find((line) => line.includes("/auth/reset?token="))!;
    expect(lines.at(-1)).toBe(`DraftMesh is running at ${origin}`);
    const same = await halfway(origin);
    expect((await same.submit("/auth/code", { code: ada.code(1) })).status).toBe(303);
    expect((await new Person(origin).submit(link, { password: OTHER, confirm: OTHER })).status).toBe(303);
    expect(await isIn(same)).toBe(false);
    await halfway(origin, "ada", OTHER);
  });

  it("slows down one address that tries many accounts, and reports what was refused without what was typed", async () => {
    const origin = await start({ DRAFTMESH_TRUSTED_PROXY: "true" });
    await owner(origin);
    const from = { "x-forwarded-for": "198.51.100.4" };
    const guess = async (headers: Record<string, string>) =>
      (await new Person(origin).fetch("/auth/login", { method: "POST", body: new URLSearchParams({ email: "typed-by-mistake", password: PASSWORD }), headers })).status;
    // No form token, so nothing is hashed; it counts all the same.
    for (let i = 0; i < 40; i += 1) expect(await guess(from)).toBe(403);
    expect(await guess(from)).toBe(429);
    expect(await guess({ "x-forwarded-for": "198.51.100.5" })).toBe(403);
    const reported = lines.filter((line) => line.includes('"ok":false'));
    expect(reported).toHaveLength(1);
    expect(reported[0]).toContain('"from":"198.51.100.4"');
    expect(lines.join("\n")).not.toContain("typed-by-mistake");
    expect(activity().every(({ ok }) => ok)).toBe(true);
  });

  it("tells an owner how well it is protected, and browsers to insist on https", async () => {
    const origin = await start();
    const ada = await owner(origin);
    const bo = await invited(origin, ada);
    expect((await ada.post("admin/security")).value).toEqual({ ok: true, value: {
      signIn: "builtin", networks: [], address: "127.0.0.1", proxyUnknown: false, keyApart: false, keyCopied: false, sessionHours: 12, idleMinutes: 60,
    } satisfies Security });
    expect((await bo.post("admin/security")).value).toMatchObject({ ok: false });
    expect((await ada.fetch("/")).headers.get("strict-transport-security")).toBeNull();
    await running!.close();
    const port = await new Promise<number>((resolve) => {
      const free = createServer().listen(0, "127.0.0.1", () => {
        const { port } = free.address() as AddressInfo;
        free.close(() => resolve(port));
      });
    });
    await start({ DRAFTMESH_PUBLIC_ORIGIN: "https://deploy.example.com", DRAFTMESH_PORT: String(port) });
    for (const path of ["/auth/login", "/v1/health", "/renderer.js"]) {
      expect((await fetch(`http://127.0.0.1:${port}${path}`)).headers.get("strict-transport-security")).toBe("max-age=31536000");
    }
  });
});
