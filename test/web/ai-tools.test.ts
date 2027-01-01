import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Manager } from "../../src/main/manager";
import { createFakeApi, fakeView } from "../../src/renderer/fake-api";
import type { DeploymentView } from "../../src/shared/contract";
import type { AiTools, AppAccess } from "../../src/shared/server-contract";
import { CONNECTION_MS, isRedirect, isRegistered, readClient, writeClient } from "../../src/web/apps";
import { readConfig } from "../../src/web/config";
import { planId } from "../../src/web/mcp-tools";
import { serve, type Running } from "../../src/web/serve";
import { Person } from "../helpers/person";

const PASSWORD = "a long enough example";
const CALLBACK = "https://tool.example.com/callback";
const VERIFIER = "v".repeat(50);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");
let dir: string;
let lines: string[];
let running: Running | null;
let origin: string;
let calls: [string, unknown[]][];
let views: DeploymentView[];
let later: number;

function fakeManager(): Manager {
  const rest = createFakeApi() as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  const own: Record<string, (...args: any[]) => Promise<unknown>> = { list: async () => views, shutdown: async () => undefined, received: async () => false };
  for (const name of ["saveSettings", "plan", "apply", "upgrade", "promote", "discardPlan", "resume", "connectSaved", "setEnvironment"]) own[name] = async () => ({ ok: true, value: null });
  return new Proxy({}, {
    get: (_, name: string) => name === "critical" ? () => false : async (...args: unknown[]) => {
      if (name !== "list") calls.push([name, args]);
      return (own[name] ?? rest[name] ?? (async () => ({ ok: true, value: null })))(...args);
    },
  }) as Manager;
}

async function start(env: Record<string, string> = {}): Promise<void> {
  mkdirSync(join(dir, "web"), { recursive: true });
  writeFileSync(join(dir, "web/index.html"), "<title>pages</title>");
  running = await serve(readConfig({ DRAFTMESH_PORT: "0", DRAFTMESH_DEPLOYER_DATA: join(dir, "data"), ...env }, dir), {
    buildManager: fakeManager, assetsDir: join(dir, "web"), log: (line) => lines.push(line),
  });
  origin = running.origin;
}

const real = Date.now;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "deployer-ai-"));
  const settings = { ...fakeView().settings, domain: "docs.example.com" };
  [lines, running, calls, later] = [[], null, [], 0];
  views = [fakeView({ id: "d1", stage: "ready", hasResources: true, url: "https://docs.example.com", settings })];
  vi.spyOn(Date, "now").mockImplementation(() => real() + later);
});
afterEach(async () => {
  await running?.close();
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

const account = (name: string) => ({ email: `${name}@example.com`, displayName: name, password: PASSWORD, confirm: PASSWORD });
async function owner(): Promise<Person> {
  const person = new Person(origin);
  expect((await person.submit(lines.find((line) => line.includes("/auth/setup?token="))!, account("ada"))).status).toBe(303);
  expect((await person.setUpAuthenticator()).status).toBe(200);
  return person;
}
async function invited(by: Person): Promise<Person> {
  const person = new Person(origin);
  expect((await person.submit((await by.post("admin/invite", ["bo@example.com"])).value.value.link, account("bo"))).status).toBe(303);
  expect((await person.setUpAuthenticator()).status).toBe(200);
  return person;
}
/** An owner of a server with AI tools turned on. */
async function ready(env: Record<string, string> = {}): Promise<Person> {
  await start(env);
  const ada = await owner();
  expect((await ada.post("admin/setAiTools", ["on"])).value.ok).toBe(true);
  return ada;
}

/** As a tool sends it: no cookie, no Origin. */
const form = (path: string, fields: Record<string, string>, headers: Record<string, string> = {}) =>
  fetch(origin + path, { method: "POST", body: new URLSearchParams(fields), headers });
async function register(redirects: string[] = [CALLBACK], name = "Example Tool"): Promise<string> {
  const response = await fetch(`${origin}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: name, redirect_uris: redirects }) });
  expect(response.status).toBe(201);
  return (await response.json() as { client_id: string }).client_id;
}
const question = (client: string, more: Record<string, string> = {}) => `/oauth/authorize?${new URLSearchParams({
  response_type: "code", client_id: client, redirect_uri: CALLBACK, state: "s1", code_challenge: CHALLENGE, code_challenge_method: "S256", resource: `${origin}/mcp`, ...more,
})}`;
interface Tokens { access_token: string; refresh_token: string }
async function codeFor(person: Person, client: string, access: AppAccess): Promise<string> {
  const back = new URL((await person.submit(question(client), { decision: "approve", access })).headers.get("location")!);
  expect(back.origin + back.pathname).toBe(CALLBACK);
  expect(back.searchParams.get("state")).toBe("s1");
  expect(back.searchParams.get("iss")).toBe(origin);
  return back.searchParams.get("code")!;
}
const trade = (client: string, code: string, more: Record<string, string> = {}) =>
  form("/oauth/token", { grant_type: "authorization_code", client_id: client, code, redirect_uri: CALLBACK, code_verifier: VERIFIER, ...more });
const renew = (client: string, token: string) => form("/oauth/token", { grant_type: "refresh_token", client_id: client, refresh_token: token });
async function connect(person: Person, access: AppAccess): Promise<Tokens & { client: string }> {
  const client = await register();
  const response = await trade(client, await codeFor(person, client, access));
  expect(response.status).toBe(200);
  return { ...await response.json() as Tokens, client };
}

const ask = (token: string | null, method: string, params: object = {}, headers: Record<string, string> = {}) => fetch(`${origin}/mcp`, {
  method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  headers: { "content-type": "application/json", ...(token === null ? {} : { authorization: `Bearer ${token}` }), ...headers },
});
async function use(token: string, name: string, args: object = {}): Promise<{ text: string; failed: boolean; json: any }> {
  const response = await ask(token, "tools/call", { name, arguments: args });
  expect(response.status).toBe(200);
  const { result } = await response.json() as { result: { content: { text: string }[]; isError?: boolean } };
  const text = result.content[0]!.text;
  return { text, failed: result.isError ?? false, json: result.isError ? null : JSON.parse(text) };
}

describe("connecting an AI tool", () => {
  it("is off until an owner turns it on", async () => {
    await start();
    const ada = await owner();
    const bo = await invited(ada);
    expect((await ask(null, "ping")).status).toBe(403);
    expect((await fetch(`${origin}/.well-known/oauth-protected-resource/mcp`)).status).toBe(404);
    expect((await fetch(`${origin}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(404);
    expect((await ada.fetch(question(writeClient({ name: "x", redirects: [CALLBACK] })))).status).toBe(403);
    expect((await bo.post("admin/setAiTools", ["on"])).value.ok).toBe(false);
    expect((await ask(null, "ping")).status).toBe(403);
    expect((await ada.post("admin/setAiTools", ["on"])).value.ok).toBe(true);
    expect((await ask(null, "ping")).status).toBe(401);
  });

  it("tells a tool where to sign in", async () => {
    await ready();
    const refused = await ask(null, "tools/list");
    expect(refused.status).toBe(401);
    const where = /resource_metadata="([^"]+)"/.exec(refused.headers.get("www-authenticate")!)![1]!;
    expect(await (await fetch(where)).json()).toMatchObject({ resource: `${origin}/mcp`, authorization_servers: [origin] });
    expect(await (await fetch(`${origin}/.well-known/oauth-authorization-server`)).json()).toMatchObject({
      issuer: origin, token_endpoint: `${origin}/oauth/token`, code_challenge_methods_supported: ["S256"],
    });
    expect((await ask("dm_oat_wrong", "tools/list")).headers.get("www-authenticate")).toContain("invalid_token");
  });

  it("asks the person first, and only looks unless they allow more", async () => {
    const ada = await ready();
    const client = await register();
    const page = await ada.fetch(question(client));
    const html = await page.text();
    expect(html).toContain("Connect Example Tool?");
    expect(html).toContain("tool.example.com");
    expect(html).toContain("ada@example.com");
    expect(html).toMatch(/value="look"[^>]* checked/);
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const denied = await ada.submit(question(client), { decision: "deny", access: "change" });
    expect(new URL(denied.headers.get("location")!).searchParams.get("error")).toBe("access_denied");

    const { access_token: token } = await connect(ada, "look");
    const { result } = await (await ask(token, "tools/list")).json() as { result: { tools: { name: string; annotations: { readOnlyHint: boolean } }[] } };
    expect(result.tools.map(({ name }) => name)).toContain("list_deployments");
    expect(result.tools.every(({ annotations }) => annotations.readOnlyHint)).toBe(true);
    const refused = await use(token, "plan_changes", { deployment: "d1" });
    expect(refused).toMatchObject({ failed: true });
    expect(calls).toEqual([]);
  });

  it("picks the request up again after the sign-in", async () => {
    const ada = await ready();
    const client = await register();
    ada.jar.clear();
    const away = await ada.fetch(question(client));
    expect(away.headers.get("location")).toMatch(/^\/auth\/login/);
    expect(away.headers.getSetCookie()[0]).toMatch(/HttpOnly; SameSite=Lax/);
    later = 60_000; // A code works once.
    await ada.submit("/auth/login", { email: "ada@example.com", password: PASSWORD });
    const second = await ada.fetch("/");
    await ada.submit(second.headers.get("location")!, { code: ada.code() });
    const on = await ada.fetch("/");
    expect(on.headers.get("location")).toBe(question(client));
    expect((await ada.fetch("/")).status).toBe(200);
  });

  it("refuses requests that were tampered with", async () => {
    const ada = await ready();
    const client = await register();
    const bad: Record<string, string>[] = [
      { redirect_uri: "https://evil.example.com/callback" }, { redirect_uri: `${CALLBACK}/more` }, { client_id: `${client}x` }, { response_type: "token" },
      { code_challenge_method: "plain" }, { code_challenge: "short" }, { resource: "https://evil.example.com/mcp" },
    ];
    for (const change of bad) {
      const response = await ada.fetch(question(client, change));
      expect([change, response.status, response.headers.get("location")]).toEqual([change, 400, null]);
    }
    // The answer has to come from the page itself, from the person who opened it, once.
    const html = await (await ada.fetch(question(client))).text();
    const request = /name="request" value="([^"]+)"/.exec(html)![1]!;
    const answer = (person: Person, headers: Record<string, string> = {}) =>
      person.fetch("/oauth/authorize", { method: "POST", body: new URLSearchParams({ request, decision: "approve", access: "change" }), headers });
    expect((await answer(ada, { origin: "https://evil.example.com" })).status).toBe(403);
    expect((await form("/oauth/authorize", { request, decision: "approve" })).status).toBe(403);
    const bo = await invited(ada);
    expect((await answer(bo)).status).toBe(403);
    expect((await answer(ada)).status).toBe(400);
  });

  it("gives out each code once, and only to who asked", async () => {
    const ada = await ready();
    const client = await register();
    const other = await register([CALLBACK], "Another Tool");
    for (const [who, change] of [[client, { code_verifier: "w".repeat(50) }], [other, {}], [client, { redirect_uri: "https://tool.example.com/" }], [client, { resource: "https://evil.example.com/" }]] as const) {
      const code = await codeFor(ada, client, "look");
      expect((await trade(who, code, change)).status).toBe(400);
      if (!("resource" in change)) expect((await trade(client, code)).status).toBe(400);
    }
    const code = await codeFor(ada, client, "look");
    expect((await trade(client, code)).status).toBe(200);
    expect(await (await trade(client, code)).json()).toEqual({ error: "invalid_grant" });
    const slow = await codeFor(ada, client, "look");
    later = 61_000;
    expect((await trade(client, slow)).status).toBe(400);
  });

  it("keeps a connection alive with one-time tokens, and ends it when one is used twice", async () => {
    const ada = await ready();
    const { client, access_token: first, refresh_token: spent } = await connect(ada, "change");
    later = 61 * 60_000;
    expect((await ask(first, "ping")).status).toBe(401);
    const next = await (await renew(client, spent)).json() as Tokens;
    expect((await ask(next.access_token, "ping")).status).toBe(200);
    // What the person allowed stays.
    expect((await use(next.access_token, "plan_changes", { deployment: "d1" })).failed).toBe(false);
    later += 5 * 60_000;
    expect(await (await renew(client, spent)).json()).toEqual({ error: "invalid_grant" });
    expect((await ask(next.access_token, "ping")).status).toBe(401);
    expect((await renew(client, next.refresh_token)).status).toBe(400);
  });

  it("ends every connection after 30 days", async () => {
    const ada = await ready();
    let { client, access_token: access, refresh_token: refresh } = await connect(ada, "look");
    for (const at of [CONNECTION_MS / 2, CONNECTION_MS - 60_000]) {
      later = at;
      ({ access_token: access, refresh_token: refresh } = await (await renew(client, refresh)).json() as Tokens);
      expect((await ask(access, "ping")).status).toBe(200);
    }
    later = CONNECTION_MS + 60_000;
    expect((await ask(access, "ping")).status).toBe(401);
    expect((await renew(client, refresh)).status).toBe(400);
  });

  it("ends with the access of its person, when it is disconnected, and when tools are turned off", async () => {
    const ada = await ready();
    const bo = await invited(ada);
    const [hers, theirs, theirOther] = [await connect(ada, "look"), await connect(bo, "look"), await connect(bo, "look")];
    const seen = async (person: Person): Promise<AiTools> => (await person.post("admin/aiTools")).value.value;
    expect((await seen(ada)).apps).toHaveLength(3);
    const own = (await seen(bo)).apps;
    expect(own.map(({ person }) => person)).toEqual(["bo@example.com", "bo@example.com"]);
    const adas = (await seen(ada)).apps.find(({ person }) => person === "ada@example.com")!;
    expect((await bo.post("admin/disconnectApp", [adas.id])).value.ok).toBe(false);
    expect((await ask(hers.access_token, "ping")).status).toBe(200);

    expect((await bo.post("admin/disconnectApp", [own[0]!.id])).value.ok).toBe(true);
    const left = await Promise.all([theirs, theirOther].map(async ({ access_token }) => (await ask(access_token, "ping")).status));
    expect(left.sort()).toEqual([200, 401]);
    const { id } = (await ada.post("admin/people")).value.people.find(({ email }: { email: string }) => email === "bo@example.com");
    await ada.post("admin/setAccess", [id, "off"]);
    for (const { access_token } of [theirs, theirOther]) expect((await ask(access_token, "ping")).status).toBe(401);

    await ada.post("admin/setAiTools", ["off"]);
    expect((await ask(hers.access_token, "ping")).status).toBe(403);
    await ada.post("admin/setAiTools", ["on"]);
    expect((await ask(hers.access_token, "ping")).status).toBe(401);
    expect((await renew(hers.client, hers.refresh_token)).status).toBe(400);
  });

  it("opens only to the networks it was given, and to no other site", async () => {
    await start({ DRAFTMESH_DEPLOYER_ALLOWED_NETWORKS: "203.0.113.0/24", DRAFTMESH_TRUSTED_PROXY: "true" });
    for (const path of ["/mcp", "/oauth/token", "/oauth/register"]) {
      expect(await (await form(path, {}, { "x-forwarded-for": "198.51.100.5" })).text()).not.toContain("AI tools");
      expect((await form(path, {}, { "x-forwarded-for": "198.51.100.5" })).status).toBe(403);
      expect((await form(path, {}, { "x-forwarded-for": "203.0.113.5", origin: "https://evil.example.com" })).status).toBe(403);
    }
    expect(await (await form("/mcp", {}, { "x-forwarded-for": "203.0.113.5" })).text()).toContain("AI tools are turned off");
  });

  it("does not take a session for a token", async () => {
    const ada = await ready();
    expect((await ada.fetch("/mcp", { method: "POST", body: "{}", headers: { "content-type": "application/json" } })).status).toBe(401);
    const { access_token: token } = await connect(ada, "change");
    expect((await fetch(`${origin}/api/call/list`, { method: "POST", headers: { origin, authorization: `Bearer ${token}`, "content-type": "application/json" }, body: '{"args":[]}' })).status).toBe(401);
  });
});

describe("what a client may be", () => {
  it("leads only to web pages, this computer and apps", () => {
    for (const good of [CALLBACK, "http://127.0.0.1:3000/cb", "http://localhost/cb", "cursor://anysphere/cb", "com.example.app:/cb"]) expect([good, isRedirect(good)]).toEqual([good, true]);
    for (const bad of ["http://tool.example.com/cb", "javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "https://a:b@example.com/", `${CALLBACK}#x`, `${CALLBACK}\r\nx`, "//example.com", 1]) {
      expect([bad, isRedirect(bad)]).toEqual([bad, false]);
    }
  });
  it("may use any port on this computer, and nothing else that it did not register", () => {
    const client = { name: "x", redirects: ["http://127.0.0.1/cb", CALLBACK] };
    expect(isRegistered(client, "http://127.0.0.1:51234/cb")).toBe(true);
    for (const other of ["http://127.0.0.1:51234/else", "http://localhost:51234/cb", "https://tool.example.com:8443/callback"]) expect(isRegistered(client, other)).toBe(false);
    expect(readClient(writeClient(client))).toEqual(client);
    expect(readClient(writeClient({ name: "x\u202e", redirects: [CALLBACK] }))).toBeNull();
  });
});

describe("the protocol", () => {
  const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };
  const modern = (method: string, more: Record<string, string> = {}) => ({ "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...more });

  it("speaks the version of today, in which each request stands for itself", async () => {
    const { access_token: token } = await connect(await ready(), "look");
    const discover = await (await ask(token, "server/discover", { _meta: META }, modern("server/discover"))).json() as any;
    expect(discover.result).toMatchObject({ resultType: "complete", supportedVersions: ["2026-07-28"], capabilities: { tools: {} }, cacheScope: "private" });
    const call = await ask(token, "tools/call", { name: "list_deployments", _meta: META }, modern("tools/call", { "mcp-name": "=?base64?bGlzdF9kZXBsb3ltZW50cw==?=" }));
    expect((await call.json() as any).result.resultType).toBe("complete");
    const code = async (response: Response) => [response.status, (await response.json() as any).error.code];
    expect(await code(await ask(token, "tools/list", { _meta: META }, modern("tools/call")))).toEqual([400, -32020]);
    expect(await code(await ask(token, "tools/call", { name: "get_logs", _meta: META }, modern("tools/call", { "mcp-name": "list_deployments" })))).toEqual([400, -32020]);
    const future = { ...META, "io.modelcontextprotocol/protocolVersion": "2099-01-01" };
    expect(await code(await ask(token, "tools/list", { _meta: future }, { ...modern("tools/list"), "mcp-protocol-version": "2099-01-01" }))).toEqual([400, -32022]);
    expect(await code(await ask(token, "initialize", { _meta: META }, modern("initialize")))).toEqual([404, -32601]);
  });

  it("speaks the older versions too", async () => {
    const { access_token: token } = await connect(await ready(), "look");
    const hello = async (protocolVersion: string) => (await (await ask(token, "initialize", { protocolVersion })).json() as any).result;
    expect(await hello("2025-06-18")).toMatchObject({ protocolVersion: "2025-06-18", serverInfo: { name: "gordolabs-deployer" } });
    expect((await hello("2024-01-01")).protocolVersion).toBe("2025-11-25");
    const note = await fetch(`${origin}/mcp`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: '{"jsonrpc":"2.0","method":"notifications/initialized"}' });
    expect(note.status).toBe(202);
    expect((await fetch(`${origin}/mcp`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(405);
    expect((await (await ask(token, "resources/list")).json() as any).error.code).toBe(-32601);
  });
});

describe("the tools", () => {
  const review = { create: [], change: [{ label: "Server", detail: "" }], remove: [], replacesMachine: true, monthlyUsd: 24, dns: null, workos: null, project: null } as unknown as NonNullable<DeploymentView["review"]>;

  it("asks a person to deploy the plan it has read, and never deploys", async () => {
    const ada = await ready();
    const { access_token: token } = await connect(ada, "change");
    expect((await use(token, "request_deploy", { deployment: "d1", plan: "x" })).text).toContain("no plan");
    views = [{ ...views[0]!, stage: "review", review }];
    const { plan } = (await use(token, "get_deployment", { deployment: "https://docs.example.com/" })).json;
    expect(plan).toMatchObject({ server_is_replaced_with_minutes_of_downtime: true });
    views = [{ ...views[0]!, review: { ...review, monthlyUsd: 48 } }];
    expect((await use(token, "request_deploy", { deployment: "d1", plan: plan.id })).text).toContain("has changed");
    const { json } = await use(token, "request_deploy", { deployment: "d1", plan: planId(views[0]!) });
    expect(json).toMatchObject({ deployed: false, a_person_deploys_it_at: `${origin}/deployment/d1` });
    expect((await ada.post("admin/activity")).value[0]).toMatchObject({ app: "Example Tool", action: "askDeploy" });

    // The address shows the plan. Neither it nor the tool's token deploys.
    expect((await ada.fetch("/deployment/d1")).headers.get("location")).toBe("/?deployment=d1");
    expect((await fetch(json.a_person_deploys_it_at, { redirect: "manual", headers: { authorization: `Bearer ${token}` } })).headers.get("location")).toMatch(/^\/auth\/login/);
    expect((await fetch(`${origin}/api/call/apply`, { method: "POST", headers: { origin, authorization: `Bearer ${token}`, "content-type": "application/json" }, body: '{"args":["d1"]}' })).status).toBe(401);
    expect(calls).toEqual([]);
    await ada.post("call/apply", ["d1"]);
    expect(calls).toEqual([["apply", ["d1"]]]);
  });

  it("reaches no running server, whatever tool is called", async () => {
    const { access_token: token } = await connect(await ready(), "change");
    views = [{ ...views[0]!, stage: "review", review }];
    const { result } = await (await ask(token, "tools/list")).json() as { result: { tools: { name: string }[] } };
    const all = { deployment: "d1", plan: planId(views[0]!), from: "d1", environment: "dev", settings: { size: "bigger" }, product: "draftmesh", runs_at: "aws" };
    for (const { name } of result.tools) {
      const { required, properties } = (result.tools.find((tool) => tool.name === name) as unknown as { inputSchema: { required: string[]; properties: object } }).inputSchema;
      expect(Object.keys(properties)).toEqual(expect.arrayContaining(required));
      await use(token, name, Object.fromEntries(required.map((key) => [key, all[key as keyof typeof all]])));
    }
    expect([...new Set(calls.map(([name]) => name))].sort()).toEqual(
      ["checkSource", "create", "discardPlan", "listedProducts", "options", "plan", "products", "resume", "saveSettings", "savedKeys", "setEnvironment", "upgrade"],
    );
    expect((await use(token, "use_saved_account", { deployment: "d1", from: "d2" })).text).toContain("connected by a person");
  });

  it("leads to the plan after a sign-in", async () => {
    const ada = await ready();
    ada.jar.clear();
    expect((await ada.fetch("/deployment/d1")).headers.get("location")).toMatch(/^\/auth\/login/);
    later = 60_000;
    await ada.submit("/auth/login", { email: "ada@example.com", password: PASSWORD });
    await ada.submit((await ada.fetch("/")).headers.get("location")!, { code: ada.code() });
    expect((await ada.fetch("/")).headers.get("location")).toBe("/?deployment=d1");
    expect((await ada.fetch("/?deployment=d1")).status).toBe(200);
  });

  it("changes the settings it names, and nothing about who gets in", async () => {
    const { access_token: token } = await connect(await ready(), "change");
    const now = views[0]!.settings;
    expect((await use(token, "change_settings", { deployment: "d1", settings: { size: "bigger", project: "Tools" } })).failed).toBe(false);
    expect(calls).toEqual([["saveSettings", ["d1", { ...now, size: "bigger", project: { id: "", name: "Tools" } }]]]);
    calls = [];
    for (const settings of [{ signIn: { kind: "builtin" } }, { allowedNetworks: [] }, { image: "x" }, { size: 4 }, { disk_gb: 1e9 }, { answers: { email: "eve@example.com" } }, { answers: { __proto__x: "x" } }, { constructor: "x" }]) {
      expect([settings, (await use(token, "change_settings", { deployment: "d1", settings })).failed]).toEqual([settings, true]);
    }
    expect(calls).toEqual([]);
  });

  it("offers nothing that can't be undone, and no secret", async () => {
    const { access_token: token } = await connect(await ready(), "change");
    const { result } = await (await ask(token, "tools/list")).json() as { result: { tools: { name: string }[] } };
    expect(result.tools.map(({ name }) => name)).toEqual([
      "list_deployments", "get_deployment", "get_logs", "list_activity", "list_products", "check_for_updates", "list_options", "list_saved_accounts",
      "create_deployment", "use_saved_account", "change_settings", "set_environment", "plan_changes", "plan_update", "request_deploy", "discard_plan", "retry",
    ]);
    for (const name of ["destroy", "deploy_plan", "apply", "delete_deployment", "constructor", "openSetupLink"]) expect((await use(token, name, { deployment: "d1" })).text).toBe("There is no such tool.");
  });

  it("answers with what a call refused, in words that fit a server", async () => {
    const { access_token: token } = await connect(await ready(), "look");
    expect((await use(token, "get_deployment", {})).text).toBe("deployment is missing.");
    expect((await use(token, "get_deployment", { deployment: "other.example.com" })).text).toContain("no such deployment");
    views = [views[0]!, { ...views[0]!, id: "d2" }];
    expect((await use(token, "get_deployment", { deployment: "docs.example.com" })).text).toContain("d1, d2");
    views = [{ ...views[0]!, stage: "failed", error: { title: "It stopped.", hint: "Try again on this computer." } }];
    expect((await use(token, "get_deployment", { deployment: "d1" })).json.error.what_to_do).toBe("Try again on the Deployer's server.");
  });

  it("waits until the work is done", async () => {
    const { access_token: token } = await connect(await ready(), "look");
    views = [{ ...views[0]!, stage: "planning" }];
    setTimeout(() => { views = [{ ...views[0]!, stage: "review", review }]; }, 300);
    expect((await use(token, "get_deployment", { deployment: "d1", wait_seconds: 20 })).json.stage).toBe("review");
  });

  it("writes down who did what with which tool, and no token anywhere", async () => {
    const ada = await ready();
    const { access_token, refresh_token } = await connect(ada, "change");
    await use(access_token, "plan_changes", { deployment: "d1" });
    await use(access_token, "list_deployments");
    const { json } = await use(access_token, "list_activity");
    expect(json.activity.slice(0, 3)).toMatchObject([
      { who: "ada@example.com", with_tool: "Example Tool", action: "plan", worked: true },
      { who: "ada@example.com", with_tool: null, action: "connectApp", about: "Example Tool (may make changes)" },
      { action: "setAiTools", about: "on" },
    ]);
    const written = lines.join("\n") + readFileSync(join(dir, "data/activity.log"), "utf8");
    for (const secret of [access_token, refresh_token]) expect(written.includes(secret)).toBe(false);
    expect(/dm_o[ar]t_/.test(written)).toBe(false);
  });
});
