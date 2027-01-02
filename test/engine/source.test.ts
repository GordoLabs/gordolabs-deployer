import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { apiOf, createSource, InvalidSource, parseRepository, type SourceOptions } from "../../src/engine/source";
import type { DeployError, SecretBox } from "../../src/shared/internal";

const PUBLIC = { repository: "https://github.com/GordoLabs/draftmesh_oss", branch: "main" };
const BUNDLED = "a".repeat(40);
const NEWEST = "b".repeat(40);
const TOKEN = "fake-repository-token";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "source-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const box = (available = true): SecretBox => ({
  available: () => available,
  encrypt: (plain) => Buffer.from(`sealed:${Buffer.from(plain).toString("hex")}`),
  decrypt: (sealed) => Buffer.from(sealed.toString().slice(7), "hex").toString(),
});

type Answer = { status: number; body?: unknown } | Error;
function open(over: Partial<SourceOptions> = {}, answer: Answer = { status: 200, body: { object: { sha: NEWEST } } }) {
  const requests: { url: string; authorization: string | null }[] = [];
  const reply = { now: answer };
  const fetchFn = (async (url: string, init: RequestInit) => {
    requests.push({ url, authorization: new Headers(init.headers).get("authorization") });
    if (reply.now instanceof Error) throw reply.now;
    const { status, body } = reply.now;
    return new Response(typeof body === "string" ? body : JSON.stringify(body ?? {}), { status });
  }) as unknown as typeof fetch;
  const source = createSource({
    path: join(dir, "source.json"), box: box(), fetchFn, now: () => new Date("2026-01-02T03:04:05.000Z"), standard: PUBLIC, defaults: { ...PUBLIC, commit: BUNDLED }, ...over,
  });
  return { source, requests, reply };
}

const failure = async (work: Promise<unknown>): Promise<string> => {
  const error = await work.then(() => null, (e: unknown) => e) as DeployError | null;
  return error ? `${error.user.title} ${error.user.hint}` : "";
};

describe("the source of one deployment", () => {
  it("is kept nowhere, and uses the token it began with for its own repository only", async () => {
    const { source, requests } = open({ path: null, standard: null, settings: "the page of the server", defaults: { repository: "https://github.com/acme/app", branch: "stable", commit: BUNDLED, token: TOKEN, needsToken: true } });
    expect(source.view()).toMatchObject({ token: "saved", commit: BUNDLED, isDefault: false });
    await source.save({ repository: "acme/app", branch: "next" });
    expect(source.release()).toMatchObject({ branch: "next", commit: NEWEST, token: TOKEN });
    await source.save({ repository: "acme/other", branch: "next" });
    expect(requests.map(({ authorization }) => authorization)).toEqual([`Bearer ${TOKEN}`, null]);
    expect(source.release().token).toBeUndefined();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("says where its token is entered again", async () => {
    const { source, requests } = open({ path: null, standard: null, settings: "the page of the server", defaults: { ...PUBLIC, commit: BUNDLED, needsToken: true } });
    await source.check();
    expect(source.view()).toMatchObject({ token: "missing", problem: { hint: "Open the page of the server and enter it again." } });
    expect(requests).toEqual([]);
  });
});

describe("parseRepository", () => {
  it.each([
    ["GordoLabs/draftmesh_oss", PUBLIC.repository],
    ["https://github.com/GordoLabs/draftmesh_oss.git", PUBLIC.repository],
    [" https://www.github.com/GordoLabs/draftmesh_oss/ ", PUBLIC.repository],
    ["github.example.com/team/draftmesh", "https://github.example.com/team/draftmesh"],
    ["https://GitHub.Example.com:8443/Team/docs", "https://github.example.com:8443/Team/docs"],
  ])("reads %s", (text, expected) => expect(parseRepository(text)).toBe(expected));

  it.each([
    "", "draftmesh", "http://github.example.com/team/draftmesh", "git@github.com:team/draftmesh", "https://github.com/team", "https://github.com/a/b/tree/main",
    "https://user:secret@github.com/a/b", "a/b#c", "a/b c", "../b", "localhost/a/b", "https://127.0.0.1/a/b", "a/b'; reboot #",
  ])("refuses %j", (text) => expect(parseRepository(text)).toBeNull());
});

it("knows where each GitHub has its API", () => {
  expect(apiOf(PUBLIC.repository)).toBe("https://api.github.com/repos/GordoLabs/draftmesh_oss");
  expect(apiOf("https://github.example.com/a/b")).toBe("https://github.example.com/api/v3/repos/a/b");
  expect(apiOf("https://team.ghe.com/a/b")).toBe("https://api.team.ghe.com/repos/a/b");
});

describe("the source", () => {
  it("is the public main branch, at the commit it came with until the branch was read", async () => {
    const { source, requests, reply } = open({}, new Error("offline"));
    expect(source.view()).toEqual({ ...PUBLIC, isDefault: true, token: "none", commit: BUNDLED, checkedAt: null, problem: null });
    await source.check();
    expect(source.release()).toEqual({ ...PUBLIC, commit: BUNDLED });
    expect(source.view().problem?.title).toBe("Could not reach github.com.");
    reply.now = { status: 200, body: { object: { sha: NEWEST } } };
    await source.check();
    expect(source.view()).toMatchObject({ commit: NEWEST, checkedAt: "2026-01-02T03:04:05.000Z", problem: null });
    expect(requests).toContainEqual({ url: "https://api.github.com/repos/GordoLabs/draftmesh_oss/git/ref/heads/main", authorization: null });
    // The next start knows it without asking.
    expect(open({}, new Error("offline")).source.latest().commit).toBe(NEWEST);
  });

  it("reads a SHA-256 repository, whose commit ids are longer", async () => {
    const long = "c".repeat(64);
    const { source } = open({}, { status: 200, body: { object: { sha: long } } });
    await source.check();
    expect(source.release().commit).toBe(long);
    expect(open({}, new Error("offline")).source.latest().commit).toBe(long);
    const { source: odd } = open({}, { status: 200, body: { object: { sha: "c".repeat(50) } } });
    await odd.check();
    expect(odd.view().problem?.title).toBe("github.com did not answer as GitHub or Forgejo does.");
  });

  it("has nothing to install without a commit", () => {
    const { source } = open({ defaults: { ...PUBLIC, commit: "0".repeat(40) } });
    expect(source.latest().commit).toBeNull();
    expect(() => source.release()).toThrow("has not been read yet");
  });

  it("reads a private repository on GitHub Enterprise, and keeps the token encrypted", async () => {
    const { source, requests } = open();
    await source.save({ repository: "https://github.example.com/team/draftmesh.git", branch: "release/2", token: ` ${TOKEN} ` });
    // First, what answers there. That needs no token.
    expect(requests).toEqual([{ url: "https://github.example.com/api/v1/version", authorization: null }, { url: "https://github.example.com/api/v3/repos/team/draftmesh/git/ref/heads/release/2", authorization: `Bearer ${TOKEN}` }]);
    expect(source.view()).toMatchObject({ repository: "https://github.example.com/team/draftmesh", branch: "release/2", isDefault: false, token: "saved" });
    expect(JSON.stringify(source.view())).not.toContain(TOKEN);
    expect(readFileSync(join(dir, "source.json"), "utf8")).not.toContain(TOKEN);
    if (process.platform !== "win32") expect(statSync(join(dir, "source.json")).mode & 0o777).toBe(0o600);
    expect(open().source.release()).toMatchObject({ commit: NEWEST, token: TOKEN });
  });

  it("never sends a token to another repository", async () => {
    const { source, requests } = open();
    await source.save({ repository: "team/one", branch: "main", token: TOKEN });
    await source.save({ repository: "team/one", branch: "next" });
    await source.save({ repository: "https://github.example.com/team/one", branch: "main" });
    expect(requests.map((r) => r.authorization)).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`, null, null]);
    expect(source.view().token).toBe("none");
    await source.save({ repository: "team/one", branch: "main", token: TOKEN });
    await source.save({ repository: "team/one", branch: "main", token: "" });
    expect(source.release()).not.toHaveProperty("token");
  });

  it("asks for the token again when it could not be kept", async () => {
    const { source } = open({ box: box(false) });
    await source.save({ repository: "team/one", branch: "main", token: TOKEN });
    expect(source.release().token).toBe(TOKEN);
    const next = open({ box: box(false) });
    expect(next.source.view().token).toBe("missing");
    expect(() => next.source.release()).toThrow("not here any more");
    await next.source.check();
    expect(next.source.view().problem?.title).toContain("not here any more");
    expect(next.requests).toEqual([]);
    await expect(next.source.save({ repository: "team/one", branch: "main" })).rejects.toMatchObject({ fields: { token: "Enter the access token again." } });
  });

  it.each<[string, Answer, RegExp]>([
    ["no such branch", { status: 404 }, /no branch "main".*private/],
    ["a refused token", { status: 401 }, /did not accept the access token/],
    ["too many requests", { status: 403 }, /too many requests/],
    ["something that is not GitHub", { status: 200, body: "<html>" }, /did not answer as GitHub or Forgejo does/],
    ["no answer", new Error(`request with ${TOKEN} failed`), /Could not reach github\.com/],
  ])("saves nothing after %s", async (_case, answer, message) => {
    const { source } = open({}, answer);
    const text = await failure(source.save({ repository: "team/one", branch: "main" }));
    expect(text).toMatch(message);
    expect(text).not.toContain(TOKEN);
    expect(source.view()).toMatchObject({ ...PUBLIC, commit: BUNDLED });
  });

  it("names the fields that are wrong, and asks nobody", async () => {
    const { source, requests } = open();
    const error = await source.save({ repository: "nothing", branch: "a..b", token: "two words" }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(InvalidSource);
    expect(Object.keys((error as InvalidSource).fields).sort()).toEqual(["branch", "repository", "token"]);
    expect(requests).toEqual([]);
  });

  it("can tell whether a commit holds the Deployer", async () => {
    const { source, requests, reply } = open({}, { status: 200, body: "FROM node AS build\nFROM node AS deployer\n" });
    const release = { ...PUBLIC, commit: NEWEST };
    expect(await source.hasDeployer(release)).toBe(true);
    expect(requests[0]!.url).toBe(`https://api.github.com/repos/GordoLabs/draftmesh_oss/contents/Dockerfile?ref=${NEWEST}`);
    reply.now = { status: 200, body: "FROM node AS build\nFROM node AS runtime\n" };
    expect(await source.hasDeployer(release)).toBe(false);
    reply.now = { status: 403 };
    expect(await source.hasDeployer(release)).toBeNull();
    reply.now = new Error("offline");
    expect(await source.hasDeployer(release)).toBeNull();
  });

  describe("at a Forgejo", () => {
    const AT = { repository: "https://git.example.com/team/app", branch: "release/2" };
    /** Forgejo 15.0.15 answered like this. */
    const forgejo = (by: Record<string, unknown>, version: [number, unknown] = [200, { version: "15.0.15+gitea-1.22.0" }]) => {
      const requests: { url: string; authorization: string | null }[] = [];
      const fetchFn = (async (url: string, init: RequestInit) => {
        requests.push({ url: url.replace("https://git.example.com/api/v1/", ""), authorization: new Headers(init.headers).get("authorization") });
        if (url.endsWith("/version")) return new Response(JSON.stringify(version[1]), { status: version[0] });
        const found = Object.entries(by).find(([part]) => url.includes(part))?.[1];
        return found === undefined ? new Response(JSON.stringify({ message: "The target couldn't be found." }), { status: 404 }) : new Response(JSON.stringify(found));
      }) as unknown as typeof fetch;
      return { requests, source: open({ fetchFn }).source };
    };
    const release = { ...AT, commit: NEWEST, token: TOKEN };

    it.each([
      ["open to everyone", [200, { version: "15.0.15+gitea-1.22.0" }]],
      ["closed to visitors", [403, { message: "Only signed in user is allowed to call APIs." }]],
    ] as [string, [number, unknown]][])("reads the branch of one that is %s", async (_, version) => {
      const { source, requests } = forgejo({ "/branches/release/2": { name: "release/2", commit: { id: NEWEST } } }, version);
      await source.save({ ...AT, token: TOKEN });
      expect(source.release()).toMatchObject({ commit: NEWEST, token: TOKEN });
      await source.check();
      // It is asked only once what it is, and not with the token.
      expect(requests).toEqual([
        { url: "version", authorization: null }, { url: "repos/team/app/branches/release/2", authorization: `Bearer ${TOKEN}` }, { url: "repos/team/app/branches/release/2", authorization: `Bearer ${TOKEN}` },
      ]);
      expect(await failure(source.save({ ...AT, branch: "none" }))).toContain('There is no branch "none"');
    });

    it.each([[1, 0, true], [1, 2, false], [0, 0, false], [undefined, 0, null]])("compares two versions: %s more, %s less", async (more, less, expected) => {
      const { source } = forgejo({ [`compare/${BUNDLED}...${NEWEST}`]: { total_commits: more }, [`compare/${NEWEST}...${BUNDLED}`]: { total_commits: less } });
      expect(await source.isAhead(release, BUNDLED)).toBe(expected);
    });

    it.each([
      ["passed", [["success", "skipped"], ["success"]]], ["failed", [["success"], ["failure"]]], ["running", [["pending"], ["success"]]], ["none", []], ["failed", [["warning"]]],
    ])("finds the checks %s, over all pages", async (expected, pages) => {
      const { source } = forgejo({
        ...Object.fromEntries(pages.map((list, i) => [`status?page=${i + 1}&`, { total_count: list.length, statuses: list.map((status) => ({ status })) }])),
        "/status": { total_count: 0, statuses: null },
      });
      expect(await source.checks(release)).toBe(expected);
    });

    it("does not take silence for passed checks", async () => {
      expect(await forgejo({}).source.checks(release)).toBe("unreadable");
      // More pages than are read.
      expect(await forgejo({ "/status": { total_count: 1, statuses: [{ status: "success" }] } }).source.checks(release)).toBe("unreadable");
    });
  });

  const answers = (by: Record<string, unknown>) => {
    const asked: string[] = [];
    const fetchFn = (async (url: string) => {
      asked.push(url);
      const found = Object.entries(by).find(([part]) => url.includes(part))?.[1];
      return typeof found === "number" ? new Response("{}", { status: found }) : new Response(JSON.stringify(found));
    }) as unknown as typeof fetch;
    return { asked, look: () => open({ fetchFn }).source.checks({ ...PUBLIC, commit: NEWEST }) };
  };
  const statuses = (...states: string[]) => ({ total_count: states.length, statuses: states.map((state) => ({ state })) });
  const runs = (...list: [status: string, conclusion: string | null][]) => ({ total_count: list.length, check_runs: list.map(([status, conclusion]) => ({ status, conclusion })) });

  it.each([
    ["passed", statuses("success"), runs()],
    ["passed", statuses(), runs(["completed", "success"], ["completed", "skipped"])],
    ["none", statuses(), runs()],
    ["none", statuses(), runs(["completed", "neutral"])],
    ["running", statuses("success", "pending"), runs()],
    ["running", statuses("success"), runs(["in_progress", null])],
    ["failed", statuses("success", "error"), runs()],
    ["failed", statuses("success", "pending"), runs(["completed", "cancelled"])],
    ["unreadable", 403, runs(["completed", "success"])],
    ["unreadable", statuses("success"), 500],
    // More than was given out: one of the others may have failed.
    ["unreadable", { ...statuses("success"), total_count: 2000 }, runs()],
  ])("finds the checks %s", async (expected, status, checks) => {
    expect(await answers({ "/status": status, "/check-runs": checks }).look()).toBe(expected);
  });

  it("asks for the runs of GitHub Actions where a token may not read checks", async () => {
    const found = (conclusion: string) => answers({ "/status": statuses("success"), "/check-runs": 403, "/actions/runs": { total_count: 1, workflow_runs: [{ status: "completed", conclusion }] } });
    expect(await found("success").look()).toBe("passed");
    expect(await found("failure").look()).toBe("failed");
    expect(await answers({ "/status": statuses("success"), "/check-runs": 403, "/actions/runs": 403 }).look()).toBe("unreadable");
  });

  it("can tell whether one version comes after another", async () => {
    const { source, requests, reply } = open({}, { status: 200, body: JSON.stringify({ status: "ahead" }) });
    const release = { ...PUBLIC, commit: NEWEST };
    const before = "c".repeat(40);
    expect(await source.isAhead(release, before)).toBe(true);
    expect(requests[0]!.url).toBe(`https://api.github.com/repos/GordoLabs/draftmesh_oss/compare/${before}...${NEWEST}?per_page=1`);
    for (const status of ["behind", "diverged", "identical"]) {
      reply.now = { status: 200, body: JSON.stringify({ status }) };
      expect(await source.isAhead(release, before)).toBe(false);
    }
    for (const now of [{ status: 404, body: "{}" }, { status: 200, body: "{}" }, { status: 200, body: "<html>" }, new Error("offline")]) {
      reply.now = now;
      expect(await source.isAhead(release, before)).toBeNull();
    }
  });
});
