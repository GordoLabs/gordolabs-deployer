// Both ends of a move at work: two managers with real folders, and what goes between them.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createAskServer } from "../../src/move/client";
import type { Ask } from "../../src/move/seal";
import type { DeploymentStore } from "../../src/shared/internal";
import { CODE_MS, createMoves, type Moves } from "../../src/web/moves";
import { change, record, setup, TOKEN } from "../main/fakes";
import { box, deployed, realStore } from "./helpers";

const ORIGIN = "https://deploy.example.com";
let dir: string;
let clock: number;
/** What the network does to the next request. */
let network: "up" | "down" | "answer lost";
let sent: string[];
let server: ReturnType<typeof setup>;
let app: ReturnType<typeof setup>;
let stores: { app: DeploymentStore; server: DeploymentStore };
let moves: Moves;
let events: string[];

const fetchFn = (async (url: string, { body }: { body: string }) => {
  sent.push(body);
  if (network === "down") throw new Error("offline");
  const [, id, ask] = /^https:\/\/deploy\.example\.com\/api\/move\/([\w-]+)\/(\w+)$/.exec(url)!;
  const reply = await moves.ask(id!, ask as Ask, JSON.parse(body) as Record<string, unknown>);
  if (network === "answer lost") throw new Error("reset");
  return new Response(JSON.stringify(reply));
}) as unknown as typeof fetch;

const openMoves = (): Moves => createMoves({
  dir: join(dir, "server/moves"), box, manager: server.manager, publicOrigin: () => ORIGIN, now: () => clock, onEvent: (action, about, ok) => void events.push(`${action} ${about} ${ok}`),
});
const code = (): string => {
  const made = moves.makeCode();
  if (!made.ok) throw new Error(made.error.title);
  return made.value.code;
};
const only = (): string => moves.arrivals()[0]!.id;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "dm-move-"));
  [clock, network, sent, events] = [Date.parse("2026-01-02T00:00:00Z"), "up", [], []];
  stores = { app: await deployed(join(dir, "app"), record()), server: realStore(join(dir, "server"), true) };
  await stores.app.setCredentials("one", { target: "digitalocean", token: TOKEN }, true);
  await stores.app.setClientSecret("one", "a-client-secret");
  server = setup([], { store: stores.server, edition: "server" });
  app = setup([], { store: stores.app, askServer: createAskServer(fetchFn) });
  moves = openMoves();
});
afterEach(async () => {
  await Promise.all([app.manager.shutdown(), server.manager.shutdown()]);
  rmSync(dir, { recursive: true, force: true });
});

describe("a move", () => {
  it("hands everything over once an owner accepts, and leaves nothing that opens the server", async () => {
    const before = await stores.app.pack("one");
    expect(await app.manager.moveTo("one", code())).toEqual({ ok: true, value: null });
    expect(await app.view()).toMatchObject({ stage: "moved", move: { to: ORIGIN, state: "waiting", silent: false } });
    expect(moves.arrivals()).toMatchObject([{ domain: "docs.example.com", product: "DraftMesh", target: "digitalocean", address: "203.0.113.50" }]);
    expect(await server.manager.list()).toEqual([]);

    const taken = await moves.accept(only());
    expect(taken).toEqual({ ok: true, value: { deployment: "one" } });
    expect(await server.view()).toMatchObject({ stage: "ready", keyDue: true, credentials: "missing", hasClientSecret: true, move: null });
    expect(await stores.server.pack("one")).toEqual(before);
    expect(moves.arrivals()).toEqual([]);
    expect(readdirSync(join(dir, "server/moves")).filter((name) => name.endsWith(".parcel"))).toEqual([]);

    expect((await app.manager.checkMove("one")).ok).toBe(true);
    expect(await app.view()).toMatchObject({ stage: "moved", credentials: "missing", move: { state: "done" } });
    expect(readdirSync(stores.app.folder("one"))).toEqual(["record.json"]);
    expect(events).toEqual(["receiveMove docs.example.com true"]);
    // A cloud key never leaves the computer, and nothing else can be read on the way.
    for (const secret of [TOKEN, "a-client-secret", "OPENSSH", "digitalocean_droplet"]) expect(sent.join()).not.toContain(secret);
    expect(JSON.stringify(await stores.server.secrets("one"))).not.toContain(TOKEN);

    expect((await app.manager.forget("one")).ok).toBe(true);
    expect(app.log).not.toContain("cleanup");
    expect(await app.manager.list()).toEqual([]);
  });

  it("locks the deployment on the computer until it is decided", async () => {
    await app.manager.moveTo("one", code());
    const { manager } = app;
    for (const work of [manager.plan("one"), manager.destroy("one", "docs.example.com"), manager.setSsh("one", false), manager.upgrade("one"), manager.forget("one", true), manager.moveTo("one", code())]) {
      expect((await work).ok).toBe(false);
    }
    expect(app.log.filter((line) => ["plan", "apply", "destroy"].includes(line))).toEqual([]);
    // Also after the app was closed.
    const later = setup([], { store: realStore(join(dir, "app"), false), askServer: createAskServer(fetchFn) });
    expect(await later.view()).toMatchObject({ stage: "moved", move: { state: "waiting" } });
    expect((await later.manager.plan("one")).ok).toBe(false);
    await later.manager.shutdown();
  });

  it("can be taken back until it is accepted, and is then not there any more", async () => {
    await app.manager.moveTo("one", code());
    const id = only();
    expect((await app.manager.takeBack("one")).ok).toBe(true);
    expect(await app.view()).toMatchObject({ stage: "ready", move: null });
    expect(await moves.accept(id)).toMatchObject({ ok: false });
    expect(await server.manager.list()).toEqual([]);

    await app.manager.moveTo("one", code());
    await moves.accept(only());
    expect((await app.manager.takeBack("one")).ok).toBe(false);
    expect(await app.view()).toMatchObject({ move: { state: "done" } });
  });

  it("comes back when an owner refuses it, with the reason", async () => {
    await app.manager.moveTo("one", code());
    expect((await moves.refuse(only())).ok).toBe(true);
    await app.manager.checkMove("one");
    expect(await app.view()).toMatchObject({ stage: "ready", move: null, problem: { title: "The web Deployer refused this deployment." } });
  });

  it("is not sent with a code that ran out, was used, or belongs elsewhere", async () => {
    const old = code();
    clock += CODE_MS;
    expect(await app.manager.moveTo("one", old)).toMatchObject({ ok: false, error: { title: "This code does not work any more." } });
    const mine = code();
    await app.manager.moveTo("one", mine);
    await app.manager.takeBack("one");
    expect(await app.manager.moveTo("one", mine)).toMatchObject({ ok: false, error: { title: "This code does not work any more." } });
    expect(await app.manager.moveTo("one", "hello")).toMatchObject({ ok: false, error: { title: "This is not a move code." } });
    expect(await app.view()).toMatchObject({ stage: "ready", move: null });
  });

  it("is refused where the site is managed already, and stays on the computer", async () => {
    await stores.server.save(record({ id: "other" }));
    server = setup([], { store: stores.server, edition: "server" });
    moves = openMoves();
    const result = await app.manager.moveTo("one", code());
    expect(result).toMatchObject({ ok: false, error: { title: "This Deployer already has a deployment for docs.example.com." } });
    expect(await app.view()).toMatchObject({ stage: "ready", move: null, problem: null });
  });

  it("does not take the web Deployer's own server away from the app", async () => {
    await stores.app.save(record({ settings: { ...record().settings, domain: "deploy.example.com" } }));
    app = setup([], { store: stores.app, askServer: createAskServer(fetchFn) });
    expect(await app.manager.moveTo("one", code())).toMatchObject({ ok: false, error: { title: "This is the web Deployer itself." } });
  });
});

describe("when the connection breaks", () => {
  it("nothing is locked before the code has proved to work", async () => {
    const mine = code();
    network = "down";
    expect((await app.manager.moveTo("one", mine)).ok).toBe(false);
    expect(await app.view()).toMatchObject({ stage: "ready", move: null });
  });

  it("the deployment stays locked while nobody knows whether it arrived", async () => {
    const mine = code();
    const ask = app.deps.askServer;
    app.deps.askServer = async (move, what, sealed) => {
      if (what === "send") network = "answer lost";
      return ask(move, what, sealed);
    };
    expect((await app.manager.moveTo("one", mine)).ok).toBe(false);
    expect(await app.view()).toMatchObject({ stage: "moved", move: { state: "sending", silent: true } });
    expect((await app.manager.plan("one")).ok).toBe(false);
    network = "up";
    await app.manager.checkMove("one");
    expect(await app.view()).toMatchObject({ move: { state: "waiting", silent: false } });
  });

  it("only the user can end it when the server never answers again, and only after a try", async () => {
    await app.manager.moveTo("one", code());
    network = "down";
    expect((await app.manager.takeBack("one", true)).ok).toBe(false);
    expect(await app.view()).toMatchObject({ stage: "moved", move: { silent: true } });
    expect((await app.manager.takeBack("one", true)).ok).toBe(true);
    expect(await app.view()).toMatchObject({ stage: "ready", move: null });
  });

  it("a server that does not know the move unlocks nothing by itself", async () => {
    await app.manager.moveTo("one", code());
    rmSync(join(dir, "server/moves"), { recursive: true });
    moves = openMoves();
    await app.manager.checkMove("one");
    expect(await app.view()).toMatchObject({ stage: "moved", move: { state: "waiting", silent: true } });
  });

  it("somebody in between can't make the app let go", async () => {
    await app.manager.moveTo("one", code());
    const forged = setup([], { store: stores.app, askServer: createAskServer((async () => new Response(JSON.stringify({ answer: '{"state":"canceled"}', proof: "AAAA" }))) as unknown as typeof fetch) });
    expect((await forged.manager.checkMove("one")).ok).toBe(false);
    expect(await forged.view()).toMatchObject({ stage: "moved", move: { state: "waiting" } });
    await forged.manager.shutdown();
  });
});

describe("the server", () => {
  it("keeps a waiting deployment over a restart, encrypted, and a code not at all", async () => {
    const unused = code();
    await app.manager.moveTo("one", code());
    const id = only();
    const kept = readFileSync(join(dir, "server/moves", `${id}.parcel`));
    expect(kept.includes("OPENSSH") || kept.includes("docs.example.com")).toBe(false);
    moves = openMoves();
    expect(only()).toBe(id);
    expect((await moves.accept(id)).ok).toBe(true);
    expect((await app.manager.takeBack("one")).ok).toBe(false);
    expect(await app.view()).toMatchObject({ move: { state: "done" } });
    expect(moves.knows((JSON.parse(Buffer.from(unused.slice(6), "base64url").toString()) as string[])[1]!)).toBe(false);
  });

  it("finishes a takeover that a restart cut short, whatever the app asks then", async () => {
    await app.manager.moveTo("one", code());
    const receive = server.manager.receive.bind(server.manager);
    // The deployment is in place, and then the server stops.
    server.manager.receive = async (parcel, id) => { await receive(parcel, id); throw new Error("stopped"); };
    const id = only();
    expect((await moves.accept(id)).ok).toBe(false);
    server = setup([], { store: stores.server, edition: "server" });
    moves = openMoves();
    expect((await app.manager.takeBack("one")).ok).toBe(false);
    expect(await app.view()).toMatchObject({ move: { state: "done" } });
    expect(await server.view()).toMatchObject({ stage: "ready" });
  });

  it("answers nobody who lacks the code", async () => {
    await app.manager.moveTo("one", code());
    const id = only();
    for (const body of [{}, { nonce: "n" }, { nonce: "n", proof: "AAAA" }, { nonce: 5, proof: null }]) {
      for (const ask of ["look", "send", "cancel"] as const) expect(await moves.ask(id, ask, body)).toEqual({ answer: '{"state":"unknown"}' });
    }
    expect(moves.arrivals()).toHaveLength(1);
  });

  it("makes no code for an address without https", () => {
    const plain = createMoves({ dir: join(dir, "x"), box, manager: server.manager, publicOrigin: () => "http://deploy.example.com", now: () => clock, onEvent: () => undefined });
    expect(plain.makeCode().ok).toBe(false);
  });
});

describe("the new key", () => {
  const arrive = async (): Promise<void> => {
    await app.manager.moveTo("one", code());
    await moves.accept(only());
    server.state.plan = [change("digitalocean_firewall", "update")];
    await stores.server.setCredentials("one", { target: "digitalocean", token: TOKEN }, true);
    server.log.length = 0;
  };
  const publicKey = async (): Promise<string> => (await stores.server.keyPair("one")).publicKey;

  it("replaces the old one step by step, and the machine keeps the one it was made with", async () => {
    await arrive();
    const old = await publicKey();
    expect(await server.manager.replaceKey("one")).toEqual({ ok: true, value: null });
    const now = await publicKey();
    expect(now).not.toBe(old);
    expect(server.log.filter((line) => /^(add|drop|apply)/.test(line))).toEqual(["apply", `add ${now}`, `drop ${old}`, "apply"]);
    expect(await server.view()).toMatchObject({ stage: "ready", keyDue: false, sshOpen: false });
    expect(await stores.server.get("one")).toMatchObject({ bootKey: old, sshCidr: "", takeover: { keyDue: false, retiring: null } });
    expect((await server.manager.replaceKey("one")).ok).toBe(false);
  });

  it("goes on where it stopped, and never forgets which key has to go", async () => {
    await arrive();
    const old = await publicKey();
    const { dropKey, addKey } = server.deps.onboarding;
    server.deps.onboarding.addKey = async () => { throw new Error("no connection"); };
    expect((await server.manager.replaceKey("one")).ok).toBe(false);
    expect(await publicKey()).toBe(old);
    server.deps.onboarding.addKey = addKey;
    server.deps.onboarding.dropKey = async () => { throw new Error("no connection"); };
    expect((await server.manager.replaceKey("one")).ok).toBe(false);
    const now = await publicKey();
    expect(now).not.toBe(old);
    expect(await server.view()).toMatchObject({ stage: "ready", keyDue: true });
    server.deps.onboarding.dropKey = dropKey;
    server.log.length = 0;
    expect((await server.manager.replaceKey("one")).ok).toBe(true);
    expect(await publicKey()).toBe(now);
    expect(server.log.filter((line) => /^(add|drop)/.test(line))).toEqual([`drop ${old}`]);
  });

  it("goes into a new machine, when one is made later", async () => {
    await arrive();
    await server.manager.replaceKey("one");
    const now = await publicKey();
    const keys: string[] = [];
    const adapter = server.deps.targets.digitalocean;
    const vars = adapter.vars;
    adapter.vars = (ctx, prepared) => (keys.push(ctx.keyPair.publicKey), vars(ctx, prepared));
    server.state.plan = [change("digitalocean_droplet", "replace")];
    await server.manager.plan("one");
    await server.manager.idle("one");
    expect(keys.at(-1)).toBe(now);
    expect(keys[0]).not.toBe(now);
    await server.manager.apply("one");
    await server.manager.idle("one");
    expect((await stores.server.get("one"))!.bootKey).toBeNull();
  });

  it("is written to Google's records before the old one goes, or Google would put that back", async () => {
    const own = record({ target: "gcp", takeover: { id: "m", keyDue: true, retiring: null } });
    const { manager, log, state, saved, secrets } = setup([own]);
    secrets.set("one", { credentials: { target: "gcp", serviceAccountJson: "{}" } });
    state.plan = [change("google_compute_instance", "update")];
    // Not while the firewall opens: then only the firewall may change.
    expect((await manager.replaceKey("one")).ok).toBe(false);
    state.plan = [];
    const plan = [change("google_compute_instance", "update")];
    const seen: string[] = [];
    const push = log.push.bind(log);
    log.push = (...lines) => { seen.push(...lines); if (lines[0] === "use next key") state.plan = plan; if (lines[0]?.startsWith("drop")) state.plan = []; return push(...lines); };
    expect(await manager.replaceKey("one")).toEqual({ ok: true, value: null });
    expect(seen.filter((line) => /^(use|apply|drop|add)/.test(line))).toEqual(["add ssh-ed25519 BBBB test", "use next key", "apply", "drop ssh-ed25519 AAAA test"]);
    expect(saved.get("one")).toMatchObject({ bootKey: null, takeover: { keyDue: false } });

    // Stopped before Google's records had the new key: the next try starts with exactly that change.
    const again = setup([record({ target: "gcp", takeover: { id: "m", keyDue: true, retiring: "ssh-ed25519 OLD test" } })]);
    again.secrets.set("one", { credentials: { target: "gcp", serviceAccountJson: "{}" } });
    again.state.plan = [change("google_compute_instance", "update")];
    again.deps.terraform.apply = async () => { again.state.plan = []; };
    expect((await again.manager.replaceKey("one")).ok).toBe(true);
    expect(again.log.filter((line) => /^(add|drop)/.test(line))).toEqual(["drop ssh-ed25519 OLD test"]);
  });
});
