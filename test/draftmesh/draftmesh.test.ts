import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDraftmesh, type DraftmeshOptions } from "../../src/draftmesh";
import { addressOf } from "../../src/draftmesh/oauth";
import type { Documentation } from "../../src/shared/contract";
import { DeployError } from "../../src/shared/internal";
import { ADDRESS, fakeDraftmesh } from "./fake";

const PNG = Buffer.from("89504e470d0a1a0a01", "hex").toString("base64");
const OTHER = Buffer.from("89504e470d0a1a0a02", "hex").toString("base64");
const doc = (markdown: string, details: Record<string, string> = {}): Documentation => ({
  name: "deployments", pictures: [],
  pages: [{ path: "deployments.md", markdown }, ...Object.entries(details).map(([name, text]) => ({ path: `deployments/${name}.md`, markdown: text }))],
});
const FIRST = "# Our deployments\n\nMade on Monday.\n\n| Who looks after it |  |\n\n## docs.example.com\n\n| Version | 1 |\n";
const SECOND = FIRST.replace("Monday", "Friday").replace("| 1 |", "| 2 |");
const title = (work: Promise<unknown>): Promise<string> => work.then(() => "worked", (error) => (error instanceof DeployError ? error.user.title : String(error)));

function open(over: Partial<DraftmeshOptions> = {}, server = fakeDraftmesh(), data = mkdtempSync(join(tmpdir(), "draftmesh-"))) {
  const opened: string[] = [];
  const who = { person: "ada", now: 1_000_000 };
  const make = () => createDraftmesh({
    data, fetchFn: server.fetchFn, now: () => who.now, person: () => who.person, callback: () => "https://deployer.example.com/draftmesh/callback",
    box: { available: () => true, encrypt: (text) => Buffer.from(Buffer.from(text).toString("base64")), decrypt: (bytes) => Buffer.from(bytes.toString(), "base64").toString() },
    openExternal: async (url) => void opened.push(url), ...over,
  });
  const it = make();
  const signIn = async (person = "ada") => {
    who.person = person;
    await it.connect(ADDRESS);
    return it.finish(person, server.approve(opened.at(-1)!));
  };
  return { it, make, opened, who, server, data, signIn };
}

describe("the address", () => {
  it("is found in whatever somebody pasted, and only with https", () => {
    for (const typed of ["docs.example.com", "https://docs.example.com/", " https://docs.example.com/mcp ", "https://docs.example.com/?openWs=a&doc=b"]) expect(addressOf(typed, false)).toBe(ADDRESS);
    for (const typed of ["", "http://docs.example.com", "https://a:b@docs.example.com", "file:///etc/passwd", "a b"]) expect(addressOf(typed, true)).toBeNull();
    expect(addressOf("http://127.0.0.1:4400/x", true)).toBe("http://127.0.0.1:4400");
    expect(addressOf("http://127.0.0.1:4400", false)).toBeNull();
  });
});

describe("signing in", () => {
  it("asks for this DraftMesh only, and keeps nothing readable", async () => {
    const { it: draftmesh, opened, signIn, data, server } = open();
    expect(await signIn()).toMatchObject({ ok: true, address: ADDRESS });
    const asked = new URL(opened[0]!);
    expect(Object.fromEntries(asked.searchParams)).toMatchObject({ response_type: "code", code_challenge_method: "S256", resource: `${ADDRESS}/mcp`, redirect_uri: "https://deployer.example.com/draftmesh/callback" });
    expect(draftmesh.view()).toEqual({ address: ADDRESS, workspace: null, savedAt: null, signedInAs: "Ada Lovelace", waiting: false, problem: null });
    expect(readdirSync(data)).toEqual(["draftmesh.bin"]);
    for (const { init } of server.state.requests) expect(init).toMatchObject({ redirect: "error", credentials: "omit" });
  });

  it("takes an answer once, from the same person, with the right state and issuer", async () => {
    const { it: draftmesh, opened, server } = open();
    await draftmesh.connect(ADDRESS);
    const answer = server.approve(opened[0]!);
    const changed = (name: string, value: string) => { const other = new URLSearchParams(answer); other.set(name, value); return other; };
    expect((await draftmesh.finish("eve", answer)).ok).toBe(false);
    expect((await draftmesh.finish("ada", changed("state", "other"))).ok).toBe(false);
    expect(draftmesh.view().waiting).toBe(true);
    expect((await draftmesh.finish("ada", changed("iss", "https://evil.example.com"))).ok).toBe(false);
    expect(draftmesh.view()).toMatchObject({ signedInAs: null, waiting: false, problem: { title: "The sign-in to DraftMesh did not work." } });
    expect((await draftmesh.finish("ada", answer)).ok).toBe(false);
  });

  it("runs out after a while, and says when it was declined", async () => {
    const { it: draftmesh, opened, server, who } = open();
    await draftmesh.connect(ADDRESS);
    who.now += 11 * 60_000;
    expect(draftmesh.view().waiting).toBe(false);
    expect((await draftmesh.finish("ada", server.approve(opened[0]!))).ok).toBe(false);
    await draftmesh.connect(ADDRESS);
    await draftmesh.finish("ada", new URLSearchParams({ error: "access_denied", state: new URL(opened[1]!).searchParams.get("state")! }));
    expect(draftmesh.view().problem?.title).toBe("The sign-in to DraftMesh was declined.");
  });

  it("says what is wrong with an address", async () => {
    const { it: draftmesh, server } = open();
    expect(await title(draftmesh.connect("http://docs.example.com"))).toBe("This is not the address of a DraftMesh.");
    expect(await title(draftmesh.connect("https://other.example.com"))).toBe("This DraftMesh did not answer.");
    server.state.registers = false;
    expect(await title(draftmesh.connect(ADDRESS))).toBe("This DraftMesh does not let apps sign in.");
  });

  it("comes back to this computer in the app", async () => {
    const { it: draftmesh, opened, server } = open({ callback: null });
    await draftmesh.connect(ADDRESS);
    const back = new URL(opened[0]!).searchParams.get("redirect_uri")!;
    expect(back).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    expect((await fetch(back.replace("127.0.0.1", "localhost")).catch(() => ({ status: 404 }))).status).toBe(404);
    expect((await fetch(`${back}?state=wrong&code=x`)).status).toBe(400);
    const page = await fetch(`${back}?${server.approve(opened[0]!)}`);
    expect([page.status, await page.text()]).toEqual([200, expect.stringContaining("You are signed in to DraftMesh")]);
    expect(draftmesh.view().signedInAs).toBe("Ada Lovelace");
    draftmesh.close();
  });

  it("does not write the sign-in where the computer can't encrypt", async () => {
    const { signIn, data, make } = open({ box: { available: () => false, encrypt: () => { throw new Error(); }, decrypt: () => { throw new Error(); } } });
    await signIn();
    expect(readFileSync(join(data, "draftmesh.json"), "utf8")).not.toMatch(/access-|refresh-/);
    expect(make().view()).toMatchObject({ address: ADDRESS, signedInAs: null });
  });
});

describe("saving", () => {
  it("creates the workspace once, then updates it around what people did", async () => {
    const { it: draftmesh, signIn, server, opened, make } = open();
    await signIn();
    expect(await draftmesh.workspaces()).toEqual({ canCreate: true, workspaces: [] });
    const pictures = [{ name: "overview.png", png: PNG }, { name: "docs.png", png: PNG }];
    expect(await draftmesh.save(doc(FIRST), pictures, { create: "Our deployments" })).toEqual({ workspace: "Our deployments", replaced: 0, kept: [] });
    expect(server.file("deployments.md")?.content).toBe(FIRST);
    expect(server.file("images/docs.png")?.content).toEqual(Buffer.from(PNG, "base64"));
    const note = '<!-- @draftmesh{"type":"comment","id":"c1"} -->';
    server.edit("deployments.md", (text) => text.replace("after it |  |", `after it | Ada |`).replace("| 1 |", `| 1${note} |`));
    server.state.calls.length = 0;
    // Also after a restart.
    const again = make();
    expect(await again.save(doc(SECOND), [{ name: "overview.png", png: OTHER }])).toEqual({ workspace: "Our deployments", replaced: 0, kept: [] });
    expect(server.file("deployments.md")?.content).toBe(SECOND.replace("after it |  |", "after it | Ada |").replace("| 2 |", `| 2${note} |`));
    expect(server.file("images/overview.png")?.content).toEqual(Buffer.from(OTHER, "base64"));
    expect(server.file("images/docs.png")).toBeUndefined();
    expect(server.state.calls).not.toContain("create_workspace");
    server.state.calls.length = 0;
    await again.save(doc(SECOND), [{ name: "overview.png", png: OTHER }]);
    expect(server.state.calls).not.toContain("save_doc");
    await again.open();
    expect(opened.at(-1)).toBe(`${ADDRESS}/?openWs=ws-1&doc=deployments.md`);
  });

  it("looks again when somebody saves at the same time, and gives up without overwriting", async () => {
    const { it: draftmesh, signIn, server } = open();
    await signIn();
    await draftmesh.save(doc(FIRST), [], { create: "D" });
    let edits = 1;
    server.state.before = (tool) => { if (tool === "save_doc" && edits-- > 0) server.edit("deployments.md", (text) => text.replace("after it |  |", "after it | Bo |")); };
    await draftmesh.save(doc(SECOND), []);
    expect(server.file("deployments.md")?.content).toBe(SECOND.replace("after it |  |", "after it | Bo |"));
    edits = 100;
    server.state.before = (tool) => { if (tool === "save_doc") server.edit("deployments.md", (text) => `${text}!`); };
    expect(await title(draftmesh.save(doc(FIRST), []))).toBe("Somebody is changing the documentation in DraftMesh.");
  });

  it("does not put pages of two versions together", async () => {
    const { it: draftmesh, signIn, server } = open();
    await signIn();
    await draftmesh.save(doc(FIRST), [], { create: "D" });
    let once = true;
    server.state.before = (tool, { offset }) => {
      if (tool !== "read_doc" || offset === 0 || !once) return;
      once = false;
      server.edit("deployments.md", (text) => `Welcome.\n\n${text}`);
    };
    await draftmesh.save(doc(SECOND), []);
    expect(server.file("deployments.md")?.content).toBe(`Welcome.\n\n${SECOND}`);
  });

  it("uses a workspace that is there, and says when it is gone", async () => {
    const { it: draftmesh, signIn, server } = open();
    server.state.canCreate = false;
    server.state.workspaces.set("team", { name: "Team", files: new Map() });
    await signIn();
    expect(await draftmesh.workspaces()).toEqual({ canCreate: false, workspaces: [{ id: "team", name: "Team" }] });
    expect(await title(draftmesh.save(doc(FIRST), []))).toBe("Choose a workspace first.");
    await draftmesh.save(doc(FIRST), [], { id: "team" });
    server.state.workspaces.clear();
    expect(await title(draftmesh.save(doc(FIRST), []))).toBe("The workspace is gone.");
    expect(draftmesh.view()).toMatchObject({ workspace: null, savedAt: null, signedInAs: "Ada Lovelace" });
  });

  it("does not create a second workspace after a save that broke off", async () => {
    const { it: draftmesh, signIn, server } = open();
    await signIn();
    server.state.before = (tool) => { if (tool === "read_doc") throw new Error("gone"); };
    expect(await title(draftmesh.save(doc(FIRST), [], { create: "D" }))).toBe("This DraftMesh did not answer.");
    server.state.before = () => undefined;
    await draftmesh.save(doc(FIRST), []);
    expect(server.state.workspaces.size).toBe(1);
    expect(server.file("deployments.md")?.content).toBe(FIRST);
  });

  it("renews the sign-in, once for everything at the same time", async () => {
    const { it: draftmesh, signIn, server, who } = open();
    await signIn();
    who.now += 3_600_000;
    server.state.access.clear();
    const before = server.state.requests.length;
    await draftmesh.workspaces();
    expect(server.state.requests.slice(before).filter(({ url }) => url.endsWith("/oauth/token"))).toHaveLength(1);
    server.state.access.clear();
    await draftmesh.workspaces();
    server.state.access.clear();
    server.state.down = true;
    expect(await title(draftmesh.workspaces())).toBe("This DraftMesh did not answer.");
    expect(draftmesh.view().signedInAs).toBe("Ada Lovelace");
    server.state.down = false;
    server.state.refresh.clear();
    expect(await title(draftmesh.workspaces())).toBe("You are signed out of DraftMesh.");
    expect(draftmesh.view().signedInAs).toBeNull();
  });
});

describe("a page for each deployment", () => {
  const DOCS = "# docs.example.com\n\nOne of [our deployments](../deployments.md).\n\n![A](../images/docs.png)\n\n| Version | 1 |\n\n## Backing up\n\nBack it up.\n";
  const WIKI = DOCS.replaceAll("docs", "wiki");
  const MAIN = "# Our deployments\n\nMade on Monday.\n\n| Who looks after it |  |\n\n## If it is lost\n\nDo this.\n";
  const note = (id: string) => `<!-- @draftmesh{"type":"comment","id":"${id}"} -->`;
  const docs = "deployments/docs.md", wiki = "deployments/wiki.md";

  it("saves each around what people did in it, before the page that leads there", async () => {
    const { it: draftmesh, signIn, server } = open();
    await signIn();
    const saved: string[] = [];
    server.state.before = (tool, { path }) => { if (tool === "save_doc") saved.push(path); };
    await draftmesh.save(doc(MAIN, { docs: DOCS, wiki: WIKI }), [], { create: "D" });
    expect(saved).toEqual([docs, wiki, "deployments.md"]);
    server.edit(docs, (text) => text.replace("Back it up.", `Back it up${note("a")}. Ada does.`));
    saved.length = 0;
    expect(await draftmesh.save(doc(MAIN, { docs: DOCS.replace("| 1 |", "| 2 |"), wiki: WIKI }), [])).toEqual({ workspace: "D", replaced: 0, kept: [] });
    expect(saved).toEqual([docs]);
    expect(server.file(docs)?.content).toBe(DOCS.replace("| 1 |", "| 2 |").replace("Back it up.", `Back it up${note("a")}. Ada does.`));
  });

  it("removes the page and the picture of a deployment that is gone, unless people wrote there", async () => {
    const { it: draftmesh, signIn, server } = open();
    await signIn();
    const pictures = ["docs.png", "wiki.png"].map((name) => ({ name, png: PNG }));
    await draftmesh.save(doc(MAIN, { docs: DOCS, wiki: WIKI }), pictures, { create: "D" });
    server.edit(wiki, (text) => text.replace("Back", `${note("a")}Back`));
    expect(await draftmesh.save(doc(MAIN), [])).toEqual({ workspace: "D", replaced: 0, kept: ["wiki"] });
    expect([docs, "images/docs.png", wiki, "images/wiki.png"].map((path) => server.file(path) !== undefined)).toEqual([false, false, true, true]);
    // From now on it is theirs.
    expect(await draftmesh.save(doc(MAIN), [])).toMatchObject({ kept: [] });
    expect(server.file(wiki)).toBeDefined();
  });

  it("takes the one document of an earlier version apart, with what people did in it", async () => {
    const part = (name: string) => `## ${name}.example.com\n\n![A](images/${name}.png)\n\n| Version | 1 |\n\n### Backing up\n\nBack it up.\n\n`;
    const old = MAIN.replace("## If", `${part("docs")}${part("gone")}${part("wiki")}## If`);
    const { it: draftmesh, signIn, server, data, make } = open();
    await signIn();
    await draftmesh.save(doc(old), [], { create: "D" });
    const file = join(data, "draftmesh.bin");
    // As that version kept it.
    const { pages, ...state } = JSON.parse(Buffer.from(readFileSync(file, "utf8"), "base64").toString());
    writeFileSync(file, Buffer.from(JSON.stringify({ ...state, written: pages["deployments.md"] })).toString("base64"));
    server.edit("deployments.md", (text) => text
      .replace("after it |  |", "after it | Ada |").replace("## docs.example.com\n", `## docs${note("a")}.example.com\n\nThe important one.\n`)
      .replace("## wiki.example.com\n", `## wiki.example.com\n${note("b")}\n`).replace("## gone.example.com\n", `## gone.example.com\n${note("c")}\n`).replace("Do this.", `Do${note("d")} this.`));
    const next = MAIN.replace("Monday", "Friday");
    expect(await make().save(doc(next, { docs: DOCS, wiki: WIKI }), [])).toMatchObject({ kept: [] });
    expect(server.file(docs)?.content).toBe(DOCS.replace("# docs", `# docs${note("a")}`).replace("[our deployments](../deployments.md).\n", "[our deployments](../deployments.md).\n\nThe important one.\n"));
    expect(server.file(wiki)?.content).toBe(WIKI.replace("# wiki.example.com\n", `# wiki.example.com\n${note("b")}\n`));
    expect(server.file("deployments.md")?.content).toBe(`${next.replace("after it |  |", "after it | Ada |").replace("Do this.", `Do${note("d")} this.`)}\n${note("c")}\n`);
  });
});

describe("several administrators", () => {
  it("share the workspace, and each needs a sign-in of their own", async () => {
    const { it: draftmesh, signIn, server, who } = open();
    await signIn("ada");
    await draftmesh.save(doc(FIRST), [], { create: "D" });
    who.person = "bo";
    expect(draftmesh.view()).toMatchObject({ workspace: "D", signedInAs: null });
    expect(await title(draftmesh.save(doc(SECOND), []))).toBe("You are signed out of DraftMesh.");
    expect(await title(draftmesh.connect("https://other.example.com"))).toBe("The documentation is saved to another DraftMesh.");
    server.state.name = "Bo";
    await signIn("bo");
    await draftmesh.save(doc(SECOND), []);
    expect(server.state.workspaces.size).toBe(1);
    draftmesh.forget("bo");
    expect(draftmesh.view().signedInAs).toBeNull();
    who.person = "ada";
    expect(draftmesh.view().signedInAs).toBe("Ada Lovelace");
  });

  it("can stop it, which leaves nothing behind here", async () => {
    const { it: draftmesh, signIn, server, data } = open();
    await signIn();
    await draftmesh.save(doc(FIRST), [], { create: "D" });
    draftmesh.disconnect();
    expect(draftmesh.view()).toMatchObject({ address: null, workspace: null, signedInAs: null });
    expect(existsSync(join(data, "draftmesh.bin"))).toBe(false);
    expect(server.file("deployments.md")?.content).toBe(FIRST);
  });
});
