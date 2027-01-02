import { createHash } from "node:crypto";
import { answerErrors, DRAFTMESH } from "../../src/products";
import { describe, expect, it, vi } from "vitest";
import type { Credentials, Result, SettingsInput } from "../../src/shared/contract";
import { LIBRARY } from "../../src/renderer/fake-api";
import { validateSettings } from "../../src/targets";
import { DeployError, NothingFoundError, type DeploymentRecord } from "../../src/shared/internal";
import { DEPLOYER_REPOSITORY } from "../../src/shared/release";
import {
  change, COMMIT, DOMAIN, gate, input, NEWER, PRIVATE_KEY, record, REPOSITORY, SETUP_URL, setup, TOKEN, update, TRACKER, TRACKER_REPOSITORY,
} from "./fakes";

const cloud = (token = TOKEN): Credentials => ({ target: "digitalocean", token });
const server = (over: object = {}): Credentials => ({
  target: "server", host: "203.0.113.60", port: 22, user: "root", auth: { kind: "password", password: "fake-password" }, ...over,
});
/** Flags of a record nothing was made for yet. */
const NOTHING = { hasResources: false, applied: false, everApplied: false, deployedDns: null, ready: false, outputs: null, sshCidr: "" };
const VANISHED = new NothingFoundError({ title: "Nothing was found.", hint: "Look in the console." });
const OWN = { target: "server" as const, server: { host: "a.example.com", port: 22, user: "root" }, sshCidr: "", accountId: null };
const problem = (r: Result<unknown>): string => (r.ok ? "" : `${r.error.title} ${r.error.hint}`);
const boom = (title: string, detail?: string): DeployError => new DeployError({ title, hint: "Try again.", detail });

async function deploy(s: ReturnType<typeof setup>, id: string): Promise<void> {
  expect(await s.manager.plan(id)).toEqual({ ok: true, value: null });
  await s.manager.idle(id);
  expect(await s.manager.apply(id)).toEqual({ ok: true, value: null });
  await s.manager.idle(id);
}

/** A new deployment, connected and configured. */
async function draft(s: ReturnType<typeof setup>): Promise<string> {
  const created = await s.manager.create("digitalocean");
  if (!created.ok) throw new Error("create failed");
  const { id } = created.value;
  await s.manager.connect(id, cloud(), false);
  expect((await s.manager.saveSettings(id, input())).ok).toBe(true);
  return id;
}

describe("a new deployment", () => {
  it("starts with defaults and a free name per target", async () => {
    const { manager } = setup();
    const [a, b, c] = await Promise.all([manager.create("aws"), manager.create("aws"), manager.create("gcp")]);
    expect([a, b, c].map((r) => r.ok && r.value.settings.name)).toEqual(["draftmesh", "draftmesh-2", "draftmesh"]);
    expect(a.ok && a.value).toMatchObject({
      stage: "draft", hasResources: false, credentials: "missing", releaseCommit: COMMIT, upgradeAvailable: false,
      settings: { diskGb: 20, signIn: { kind: "builtin" }, image: { kind: "release" } },
    });
  });

  it("goes from plan to ready, saving that resources exist before Terraform makes any", async () => {
    const s = setup();
    const id = await draft(s);
    await s.manager.plan(id);
    await s.manager.idle(id);
    expect(await s.view(id)).toMatchObject({
      stage: "review", hasResources: false,
      review: {
        create: [{ label: "Documents disk", count: 1 }, { label: "Server", count: 1 }, { label: "Firewall", count: 1 }],
        change: [], remove: [], replacesMachine: false, monthlyUsd: 24, pricingUrl: null,
      },
    });
    expect(s.runs[0]!.vars).toMatchObject({ ssh: "203.0.113.7/32", prepared: true });
    s.log.length = 0;
    await s.manager.apply(id);
    await s.manager.idle(id);
    expect(s.log.slice(0, 5)).toEqual([
      "save resources=true applied=false ready=false ssh=203.0.113.7/32",
      "apply",
      "save resources=true applied=true ready=false ssh=203.0.113.7/32",
      "follow",
      expect.stringContaining("save"),
    ]);
    expect(s.saved.get(id)).toMatchObject({ applied: true, ready: true, hostKey: "SHA256:new", outputs: { publicIp: "203.0.113.50" } });
    expect(await s.view(id)).toMatchObject({ stage: "ready", sshOpen: true, url: `https://${DOMAIN}`, finishing: { setupLinkReady: true } });
  });

  it("does not call Terraform when the record cannot be saved first", async () => {
    const s = setup();
    const id = await draft(s);
    await s.manager.plan(id);
    await s.manager.idle(id);
    s.deps.store.save = async () => { throw new Error("disk full"); };
    await s.manager.apply(id);
    await s.manager.idle(id);
    expect(s.log).not.toContain("apply");
    expect(await s.view(id)).toMatchObject({ stage: "failed", hasResources: false });
  });

  it("keeps hasResources after a failed apply, marks the step and redacts secrets", async () => {
    const s = setup();
    const id = await draft(s);
    s.deps.terraform.apply = async (_run, onEvent) => {
      onEvent({ kind: "start", address: "digitalocean_volume.this", action: "create", message: "" });
      onEvent({ kind: "done", address: "digitalocean_volume.this", action: "create", elapsedSeconds: 12, message: "" });
      onEvent({ kind: "start", address: "digitalocean_droplet.this", action: "create", message: "" });
      throw boom("The deployment did not finish.", `token ${TOKEN} key ${PRIVATE_KEY}`);
    };
    await deploy(s, id);
    const view = await s.view(id);
    expect(view).toMatchObject({ stage: "failed", hasResources: true, error: { title: "The deployment did not finish.", detail: "token [hidden] key [hidden]" } });
    expect(view.progress).toEqual([
      { id: "documents-disk", label: "Documents disk", state: "done", note: "12 s" },
      { id: "server", label: "Server", state: "failed" },
      { id: "firewall", label: "Firewall", state: "pending" },
    ]);
    expect(problem(await s.manager.forget(id))).toContain("still has a server");
  });

  it("logs what each step does, without secrets, and keeps it when the step fails", async () => {
    const s = setup();
    const id = await draft(s);
    s.deps.terraform.plan = async (_run, onEvent) => {
      onEvent({ kind: "init", message: `Initializing with ${TOKEN}` });
      throw boom("The plan could not be worked out.");
    };
    await s.manager.plan(id);
    await s.manager.idle(id);
    const logs = (await s.view(id)).progress.map(({ state, log }) => [state, log?.map(({ text }) => text)]);
    expect(logs).toEqual([
      ["done", ["Looking for the deployment tool on this computer.", "The deployment tool is ready."]],
      ["done", expect.arrayContaining([`Version ${COMMIT.slice(0, 7)} from ${REPOSITORY}, branch main`, "All checks passed."])],
      ["failed", ["Initializing with [hidden]", "The plan could not be worked out."]],
    ]);

    // The next try starts with empty logs.
    s.deps.terraform.plan = async () => s.state.plan;
    const hold = gate();
    s.deps.terraform.apply = async (_run, onEvent) => {
      onEvent({ kind: "progress", address: "digitalocean_droplet.this", message: `Open ${SETUP_URL} with ${PRIVATE_KEY}` });
      await hold.wait;
    };
    await s.manager.plan(id);
    await s.manager.idle(id);
    s.views.length = 0;
    await s.manager.apply(id);
    // A line of output reaches the pages by itself, a moment later.
    await vi.waitFor(() => expect(s.views.at(-1)!.progress[1]!.log?.map(({ text }) => text)).toEqual(["Open [setup link hidden] with [hidden]"]));
    hold.open();
    await s.manager.idle(id);
  });

  it("logs what the checks after a deployment found, each thing once", async () => {
    const s = setup([record({ ready: false })]);
    s.deps.finisher.follow = async ({ onUpdate }) => {
      onUpdate(update({ dnsState: "waiting", siteState: "pending", setupUrl: null }));
      onUpdate(update({ dnsState: "waiting", siteState: "pending", setupUrl: null }));
      onUpdate(update({ dnsState: "wrong", dnsFound: ["198.51.100.4"], siteState: "pending", setupUrl: null }));
      onUpdate(update({ siteState: "active", setupUrl: null }));
      onUpdate(update({ siteState: "failed", setupUrl: null }));
      throw boom("No certificate.");
    };
    await s.manager.list();
    await s.manager.idle("one");
    const { dns, site } = (await s.view()).finishing!;
    expect(dns.log.map(({ text }) => text)).toEqual([
      `Looked up ${DOMAIN}: no address yet.`, `Looked up ${DOMAIN}: it leads to 198.51.100.4, not to 203.0.113.50.`, `${DOMAIN} leads to the server at 203.0.113.50.`,
    ]);
    expect(site.log.map(({ text }) => text)).toEqual([`Asking https://${DOMAIN} until it answers with a security certificate.`, "No certificate."]);
  });

  it("turns an unknown exception into a generic error without a stack", async () => {
    const s = setup();
    const id = await draft(s);
    s.deps.terraform.plan = async () => { throw new TypeError("x is not a function"); };
    await s.manager.plan(id);
    await s.manager.idle(id);
    const { error } = await s.view(id);
    expect(error).toEqual({ title: "Something unexpected went wrong.", hint: expect.any(String), detail: "x is not a function" });
  });

  it("refuses to plan without credentials or with incomplete settings, and to apply without a review", async () => {
    const s = setup();
    const created = await s.manager.create("digitalocean");
    const id = created.ok ? created.value.id : "";
    expect(problem(await s.manager.plan(id))).toContain("not connected");
    await s.manager.connect(id, cloud(), false);
    s.state.fields = { domain: "Enter the web address." };
    expect(await s.manager.plan(id)).toMatchObject({ ok: false, fields: { domain: "Enter the web address." } });
    expect(await s.manager.saveSettings(id, input())).toMatchObject({ ok: false, fields: { domain: "Enter the web address." } });
    expect(problem(await s.manager.apply(id))).toContain("Review the changes first");
    expect(s.log).not.toContain("plan");
    expect(await s.manager.forget(id)).toEqual({ ok: true, value: null });
    expect(s.removed).toEqual([id]);
  });

  it("drops a reviewed plan when the settings change", async () => {
    const s = setup();
    const id = await draft(s);
    await s.manager.plan(id);
    await s.manager.idle(id);
    await s.manager.saveSettings(id, input({ diskGb: 50 }));
    expect(s.log.at(-1)).toBe("discard");
    expect(await s.view(id)).toMatchObject({ stage: "draft", review: null, settings: { diskGb: 50 } });
    expect((await s.manager.apply(id)).ok).toBe(false);
  });
});

describe("one operation at a time", () => {
  it("refuses a second call while the first runs, even in the same tick", async () => {
    const s = setup();
    const id = await draft(s);
    const [a, b] = await Promise.all([s.manager.plan(id), s.manager.plan(id)]);
    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    await s.manager.idle(id);

    const hold = gate();
    s.deps.terraform.apply = () => hold.wait;
    await s.manager.apply(id);
    expect(s.manager.critical()).toBe(true);
    for (const call of [
      s.manager.plan(id), s.manager.apply(id), s.manager.destroy(id, DOMAIN), s.manager.setSsh(id, true),
      s.manager.saveSettings(id, input()), s.manager.connect(id, cloud(), false), s.manager.forget(id),
    ]) expect(problem(await call)).toContain("busy");
    hold.open();
    await s.manager.idle(id);
    expect(s.manager.critical()).toBe(false);
  });

  it("aborts what runs on shutdown and refuses anything new", async () => {
    const s = setup();
    const id = await draft(s);
    s.deps.terraform.plan = ({ signal }) => new Promise((_done, reject) => signal!.addEventListener("abort", () => reject(boom("Stopped."))));
    await s.manager.plan(id);
    await vi.waitFor(async () => expect((await s.view(id)).progress[2]!.state).toBe("active"));
    await s.manager.shutdown();
    expect(problem(await s.manager.plan(id))).toContain("closing");
  });
});

describe("connect", () => {
  it("refuses another account once resources exist, and keeps the old credentials", async () => {
    const s = setup([record()]);
    s.state.account = { accountId: "id-other", accountLabel: "Someone else" };
    expect(problem(await s.manager.connect("one", cloud("other-fake-token"), false))).toMatch(/different account.*"Acme"/);
    expect(s.secrets.get("one")!.credentials).toEqual(cloud());
    s.state.account = { accountId: "id-acme", accountLabel: "Acme" };
    expect(await s.manager.connect("one", cloud(), false)).toEqual({ ok: true, value: { kind: "connected", accountLabel: "Acme" } });
  });

  it("redacts a token that was refused, and refuses to remember without a safe place", async () => {
    const s = setup([], { canRemember: () => false });
    const created = await s.manager.create("digitalocean");
    const id = created.ok ? created.value.id : "";
    expect(problem(await s.manager.connect(id, cloud(), true))).toContain("cannot store");
    s.deps.targets.digitalocean.verify = async () => { throw boom("Not accepted.", "Bearer other-fake-token"); };
    expect(await s.manager.connect(id, cloud("other-fake-token"), false)).toMatchObject({ ok: false, error: { detail: "Bearer [hidden]" } });
  });

  it("keeps a picked key file usable until it was accepted", async () => {
    const s = setup();
    const created = await s.manager.create("gcp");
    const id = created.ok ? created.value.id : "";
    const verify = s.deps.targets.gcp.verify;
    s.deps.targets.gcp.verify = async () => { throw boom("Not accepted."); };
    await s.manager.connect(id, { target: "gcp", keyFileRef: "r" }, false);
    expect(s.released).toEqual([]);
    s.deps.targets.gcp.verify = verify;
    await s.manager.connect(id, { target: "gcp", keyFileRef: "r" }, false);
    expect(s.released).toEqual(["r"]);
    expect(s.secrets.get(id)!.credentials).toEqual({ target: "gcp", serviceAccountJson: "{}" });
  });

  it("connects to Google Cloud without a key file: the private half stays here, and is there before the public one is given out", async () => {
    const s = setup();
    const created = await s.manager.create("gcp");
    const id = created.ok ? created.value.id : "";
    const details = { target: "gcp", identityProvider: "https://iam.example.com/p", serviceAccount: "deployer@example.com" } as const;
    expect(problem(await s.manager.connect(id, details, false))).toContain("no key for Google Cloud yet");
    const first = await s.manager.googleKey(id);
    const { googleKey } = s.secrets.get(id)!;
    expect(googleKey).toContain("PRIVATE KEY");
    expect(Object.keys((JSON.parse(first.ok ? first.value.json : "") as { keys: object[] }).keys[0]!).sort()).toEqual(["alg", "e", "kid", "kty", "n", "use"]);
    // The file may already be at Google, so it is always the same one.
    expect(await s.manager.googleKey(id)).toEqual(first);
    const { verify } = s.deps.targets.gcp;
    s.deps.targets.gcp.verify = async () => { throw new Error(`no: ${googleKey!.split("\n")[1]}`); };
    expect(JSON.stringify(await s.manager.connect(id, details, false))).not.toContain(googleKey!.split("\n")[1]!);
    s.deps.targets.gcp.verify = verify;
    expect((await s.manager.connect(id, details, false)).ok).toBe(true);
    expect(s.secrets.get(id)).toEqual({ credentials: { ...details, privateKey: googleKey }, googleKey: undefined });
    expect(await s.manager.googleKey(id)).toEqual(first);
    expect((await s.manager.googleKey((await s.manager.create("aws").then((r) => (r.ok ? r.value.id : ""))))).ok).toBe(false);
  });

  it("signs in afresh for each run of Terraform, where a sign-in does not last", async () => {
    const s = setup([record({ settings: input() })]);
    let asked = 0;
    s.deps.targets.digitalocean.session = async () => ({ SHORT: `token-${(asked += 1)}` });
    const applied = vi.spyOn(s.deps.terraform, "apply");
    await s.manager.saveSettings("one", input({ size: "s-4vcpu-8gb" }));
    await deploy(s, "one");
    const used = [s.runs[0]!, applied.mock.calls[0]![0]];
    expect(used.map((r) => r.env.SHORT)).toEqual(["token-1", "token-2"]);
    for (const r of used) expect(r.redact).toContain(r.env.SHORT);
  });

  it("onboards a server: fingerprint first, then the address and key are recorded", async () => {
    const s = setup();
    const created = await s.manager.create("server");
    const id = created.ok ? created.value.id : "";
    expect(await s.manager.connect(id, server(), false)).toEqual({ ok: true, value: { kind: "confirmHostKey", fingerprint: "SHA256:shown" } });
    expect((await s.view(id)).credentials).toBe("missing");
    await s.manager.connect(id, server({ acceptedFingerprint: "SHA256:shown" }), false);
    expect(s.saved.get(id)).toMatchObject({ server: { host: "203.0.113.60", port: 22, user: "root" }, hostKey: "SHA256:shown" });
    expect((await s.view(id)).credentials).toBe("remembered");
    expect(JSON.stringify([...s.saved.values()])).not.toContain("fake-password");
  });

  it("refuses another host once a server is set up, and a host another deployment uses", async () => {
    const mine = { target: "server" as const, server: { host: "a.example.com", port: 22, user: "root" } };
    const s = setup([record(mine), record({ id: "two", target: "server", hasResources: false, applied: false, ready: false })]);
    expect(problem(await s.manager.connect("one", server(), false))).toContain("different server");
    expect(problem(await s.manager.connect("two", server({ host: "A.example.com" }), false))).toContain("already runs");
  });
});

describe("changing a deployment that exists", () => {
  it("refuses what would strand the machine and allows the rest", async () => {
    const s = setup([record({ settings: input({ dnsZone: "example.com" }) })]);
    const refused = await s.manager.saveSettings("one", input({ name: "other", region: "ams3", zone: "b", diskGb: 40 }));
    expect(Object.keys(refused.ok ? {} : refused.fields!).sort()).toEqual(["diskGb", "name", "region", "zone"]);
    const allowed = input({ domain: "wiki.example.com", size: "s-4vcpu-8gb", image: { kind: "custom", image: "registry.example.com/x:1" } });
    expect(await s.manager.saveSettings("one", allowed)).toMatchObject({ ok: true, value: { settings: allowed } });
  });

  it("shuts a machine down before it is replaced, where the provider needs that", async () => {
    const s = setup([record({ target: "azure" })]);
    for (const [size, action] of [["s-4vcpu-8gb", "update"], ["s-2vcpu-4gb", "replace"]] as const) {
      await s.manager.saveSettings("one", input({ size }));
      s.state.plan = [change("azurerm_linux_virtual_machine", action), change("azurerm_network_security_group", "update")];
      s.log.length = 0;
      await deploy(s, "one");
      const at = s.log.findIndex((line) => line.startsWith("stop to replace"));
      expect(at >= 0).toBe(action === "replace");
      if (at >= 0) expect([s.log[at], s.log.indexOf("apply") > at]).toEqual(["stop to replace azurerm_linux_virtual_machine.this", true]);
    }
  });

  it("records the new settings only when their plan is applied", async () => {
    const s = setup([record()]);
    await s.manager.saveSettings("one", input({ domain: "wiki.example.com", clientSecret: "new-fake-secret" }));
    expect(s.saved.get("one")!.settings).toEqual(input());
    s.state.plan = [change("digitalocean_droplet", "replace")];
    await s.manager.plan("one");
    await s.manager.idle("one");
    expect(await s.view()).toMatchObject({ stage: "review", review: { replacesMachine: true, change: [{ label: "Server", count: 1 }] } });
    await s.manager.discardPlan("one");
    expect(await s.view()).toMatchObject({ stage: "ready", settings: { domain: DOMAIN, diskGb: 20 }, hasClientSecret: false });
    expect(s.log).not.toContain("set client secret");

    await s.manager.saveSettings("one", input({ domain: "wiki.example.com" }));
    s.deps.finisher.follow = async () => { throw boom("No certificate."); };
    await deploy(s, "one");
    expect(s.saved.get("one")).toMatchObject({ settings: { domain: "wiki.example.com" }, hostKey: null, ready: false });
  });

  it("does not open SSH again by itself, and refreshes the address when it is open", async () => {
    const s = setup([record({ sshCidr: "" }), record({ id: "two" })]);
    s.state.ip = "198.51.100.9";
    for (const id of ["one", "two"]) {
      await s.manager.plan(id);
      await s.manager.idle(id);
    }
    expect(s.runs.map((r) => r.vars.ssh)).toEqual(["", "198.51.100.9/32"]);
  });

  it("skips an empty review", async () => {
    const s = setup([record()]);
    s.state.plan = [];
    await s.manager.plan("one");
    await s.manager.idle("one");
    expect(await s.view()).toMatchObject({ stage: "ready", review: null });
    expect(s.log).not.toContain("apply");
  });

  it("completes an apply that was cut short after its last resource", async () => {
    const s = setup([record({ applied: false, ready: false, outputs: null })]);
    expect(await s.view()).toMatchObject({ stage: "failed", hasResources: true, error: { hint: expect.stringContaining("in your account") } });
    s.state.plan = [];
    await s.manager.plan("one");
    await s.manager.idle("one");
    expect(s.log).toContain("apply");
    expect(await s.view()).toMatchObject({ stage: "ready" });
    expect(s.saved.get("one")!.outputs!.publicIp).toBe("203.0.113.50");
  });

  it("asks for a client secret this computer has lost, once", async () => {
    const oidc = { signIn: { kind: "oidc" as const, issuer: "https://id.example.com", clientId: "x", name: "" } };
    const s = setup([record({ settings: input(oidc) })]);
    const lost = await s.manager.plan("one");
    expect(lost).toMatchObject({ ok: false, fields: { clientSecret: expect.any(String) } });
    expect((await s.manager.setSsh("one", false)).ok).toBe(false);
    expect(s.log).not.toContain("plan");
    await s.manager.saveSettings("one", input({ ...oidc, clientSecret: "new-fake-secret" }));
    await s.manager.plan("one");
    await s.manager.idle("one");
    expect(s.runs[0]!.env.TF_VAR_extra_env).toBe('{"SECRET":"new-fake-secret"}');
    expect(JSON.stringify(s.runs[0]!.vars)).not.toContain("new-fake-secret");
    expect(s.runs[0]!.redact).toEqual(expect.arrayContaining(["new-fake-secret", TOKEN, PRIVATE_KEY]));
    expect(JSON.stringify(s.views)).not.toContain("new-fake-secret");
  });

  it("goes back to ready after a plan that failed", async () => {
    const s = setup([record()]);
    s.deps.terraform.plan = async () => { throw boom("Expired."); };
    await s.manager.plan("one");
    await s.manager.idle("one");
    expect((await s.view()).stage).toBe("failed");
    await s.manager.connect("one", cloud(), false);
    expect(await s.view()).toMatchObject({ stage: "ready", error: null });
  });
});

describe("finishing", () => {
  it("never shows the setup link outside main", async () => {
    const s = setup();
    s.deps.finisher.follow = async ({ onUpdate }) => {
      onUpdate(update({ installLines: [`Open ${SETUP_URL} to start`] }));
      throw boom("The site did not answer.", `log: ${SETUP_URL}`);
    };
    const id = await draft(s);
    await deploy(s, id);
    const view = await s.view(id);
    expect(view).toMatchObject({ stage: "failed", finishing: { setupLinkReady: true, install: { lines: ["Open [setup link hidden] to start"] } } });
    expect(JSON.stringify([s.views, view, [...s.saved.values()], s.log])).not.toContain("one-time-value");
    await s.manager.openSetupLink(id);
    expect(s.opened).toEqual([SETUP_URL]);
  });

  it("refuses a setup link to anywhere but the site, and forgets a used one", async () => {
    const s = setup([record({ ready: false })]);
    s.deps.finisher.follow = async ({ onUpdate }) => onUpdate(update({ setupUrl: `https://${DOMAIN}.evil.example/auth/setup?token=x` }));
    await s.manager.idle("one");
    expect((await s.manager.openSetupLink("one")).ok).toBe(false);
    await s.manager.renewSetupLink("one");
    expect((await s.view()).finishing!.setupLinkReady).toBe(true);
    s.deps.finisher.setupLink = async () => "http://docs.example.com/auth/setup?token=x";
    expect((await s.manager.renewSetupLink("one")).ok).toBe(false);
    expect((await s.manager.openSetupLink("one")).ok).toBe(false);
    s.deps.finisher.setupLink = async () => null;
    expect(problem(await s.manager.renewSetupLink("one"))).toContain("already has an owner");
    expect(await s.manager.openSite("one")).toEqual({ ok: true, value: null });
    expect(s.opened).toEqual([`https://${DOMAIN}/`]);
  });

  it("continues by itself after a restart, and with resume after a failure", async () => {
    const s = setup([record({ ready: false })], {});
    const { follow } = s.deps.finisher;
    let fail = true;
    s.deps.finisher.follow = async (i) => (fail ? Promise.reject(boom("Timed out.")) : follow(i));
    await s.manager.idle("one");
    expect(await s.view()).toMatchObject({ stage: "failed", error: { title: "Timed out." } });
    fail = false;
    expect((await s.manager.resume("one")).ok).toBe(true);
    await s.manager.idle("one");
    expect(await s.view()).toMatchObject({ stage: "ready", error: null });
    expect((await s.manager.resume("one")).ok).toBe(false);
  });

  it("names the button to press when the user's address has changed", async () => {
    const s = setup([record({ ready: false })]);
    s.state.ip = "198.51.100.9";
    s.deps.finisher.follow = async () => { throw boom("Could not sign in to the server."); };
    await s.manager.idle("one");
    expect((await s.view()).error!.hint).toContain('"Allow this computer"');
  });

  it("does not hold up other work: opening SSH stops and restarts it", async () => {
    const s = setup([record({ ready: false })]);
    let follows = 0;
    s.deps.finisher.follow = ({ signal }) => {
      follows += 1;
      return new Promise((_done, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
    };
    await vi.waitFor(() => expect(follows).toBe(1));
    expect((await s.view()).stage).toBe("finishing");
    s.state.plan = [change("digitalocean_firewall", "update")];
    s.state.ip = "198.51.100.9";
    expect(await s.manager.setSsh("one", true)).toEqual({ ok: true, value: null });
    await vi.waitFor(() => expect(follows).toBe(2));
    expect(await s.view()).toMatchObject({ stage: "finishing", error: null });
    expect(s.saved.get("one")!.sshCidr).toBe("198.51.100.9/32");
    await s.manager.shutdown();
  });

  it("pins the first host key for the connections that follow", async () => {
    const s = setup([record({ ready: false, hostKey: null })]);
    const seen: (string | null)[] = [];
    s.deps.finisher.follow = async ({ ssh }) => {
      seen.push(ssh.hostKey);
      ssh.onHostKey?.("SHA256:first");
      ssh.onHostKey?.("SHA256:second");
      seen.push(ssh.hostKey);
    };
    await s.manager.idle("one");
    expect(seen).toEqual([null, "SHA256:first"]);
    expect(s.saved.get("one")!.hostKey).toBe("SHA256:first");
  });
});

describe("setSsh", () => {
  it("closes SSH without a review when only the firewall changes", async () => {
    const s = setup([record()]);
    s.state.plan = [change("digitalocean_firewall", "update")];
    expect((await s.manager.setSsh("one", false)).ok).toBe(true);
    expect(s.log).toEqual(["plan", "apply", "save resources=true applied=true ready=true ssh=closed"]);
    expect(await s.view()).toMatchObject({ stage: "ready", sshOpen: false });
    expect(problem(await s.manager.renewSetupLink("one"))).toContain('"Allow this computer"');
  });

  it.each([
    [[change("digitalocean_firewall", "update"), change("digitalocean_droplet", "replace")]],
    [[change("aws_security_group", "replace")]],
  ])("refuses when anything else would change", async (plan) => {
    const s = setup([record()]);
    s.state.plan = plan;
    expect(problem(await s.manager.setSsh("one", false))).toContain("more than the firewall");
    expect(s.log).toEqual(["plan", "discard"]);
    expect(await s.view()).toMatchObject({ stage: "ready", sshOpen: true, error: null });
  });

  it("still says open when closing failed", async () => {
    const s = setup([record()]);
    s.state.plan = [change("digitalocean_firewall", "update")];
    s.deps.terraform.apply = async () => { throw boom("Refused."); };
    expect((await s.manager.setSsh("one", false)).ok).toBe(false);
    expect(await s.view()).toMatchObject({ stage: "ready", sshOpen: true });
  });

  it("is not for the user's own server, nor during a review", async () => {
    const s = setup([record({ target: "server", server: { host: "a.example.com", port: 22, user: "root" } }), record({ id: "two" })]);
    expect((await s.manager.setSsh("one", true)).ok).toBe(false);
    await s.manager.plan("two");
    await s.manager.idle("two");
    expect(problem(await s.manager.setSsh("two", true))).toContain("reviewed changes");
  });
});

describe("upgrade", () => {
  it("is refused on the same release, and moves a draft along by itself", async () => {
    const s = setup([record()]);
    expect((await s.manager.upgrade("one")).ok).toBe(false);
    const old = setup([record({ hasResources: false, applied: false, ready: false })], { releaseCommit: NEWER });
    expect(await old.view()).toMatchObject({ releaseCommit: NEWER, upgradeAvailable: false });
    expect(old.log).toContain("refresh templates");
  });

  it("keeps the old release until applied, also when the plan is discarded", async () => {
    const s = setup([record()], { releaseCommit: NEWER });
    expect((await s.view()).upgradeAvailable).toBe(true);
    s.state.plan = [change("digitalocean_droplet", "replace")];
    await s.manager.upgrade("one");
    await s.manager.idle("one");
    expect(s.log).toEqual(["refresh templates", "plan"]);
    expect(s.runs[0]!.vars.commit).toBe(NEWER);
    await s.manager.discardPlan("one");
    expect(s.saved.get("one")!.releaseCommit).toBe(COMMIT);
    expect(await s.view()).toMatchObject({ stage: "ready", upgradeAvailable: true });

    // The refreshed templates would replace the machine, so a firewall change is not possible yet.
    expect(problem(await s.manager.setSsh("one", false))).toContain("such as an update");
    expect(s.runs[1]!.vars.commit).toBe(COMMIT);

    await s.manager.upgrade("one");
    await s.manager.idle("one");
    await s.manager.apply("one");
    await s.manager.idle("one");
    expect(s.saved.get("one")).toMatchObject({ releaseCommit: NEWER, ready: true, hostKey: "SHA256:new" });
    expect((await s.view()).upgradeAvailable).toBe(false);
  });
});

/** What the plan of an update says about a cloud server that stays. */
const INSTALL = { address: "terraform_data.install", type: "terraform_data", action: "create" as const };

describe("an update of a cloud server that stays", () => {
  const open = (over: Partial<DeploymentRecord> = {}) => {
    const s = setup([record(over)], { releaseCommit: NEWER });
    s.state.outputs = { public_ip: "203.0.113.50", install_script: "the new script" };
    const ssh = () => s.saved.get("one")!.sshCidr;
    // As Terraform would: the script differs until it is applied, and so does the firewall.
    let [applied, firewall] = [false, ssh()];
    s.deps.terraform.plan = async (run) => {
      s.runs.push(run);
      if (run.replace) return [change("digitalocean_droplet", "replace"), INSTALL];
      return [...(applied ? [] : [INSTALL]), ...(run.vars.ssh === firewall ? [] : [change("digitalocean_firewall", "update")])];
    };
    s.deps.terraform.apply = async (run) => { s.log.push(`apply ssh=${String(run.vars.ssh) || "closed"}`); [applied, firewall] = [true, String(run.vars.ssh)]; };
    const scripts: (string | undefined)[] = [];
    const follow = s.deps.finisher.follow;
    const world = { broken: false };
    s.deps.finisher.follow = async (options) => {
      scripts.push(options.script);
      if (world.broken) throw boom("The installation failed.");
      return follow(options);
    };
    return { ...s, scripts, world };
  };
  const upgrade = async (s: ReturnType<typeof open>) => {
    expect((await s.manager.upgrade("one")).ok).toBe(true);
    await s.manager.idle("one");
  };
  const apply = async (s: ReturnType<typeof open>) => {
    expect((await s.manager.apply("one")).ok).toBe(true);
    await s.manager.idle("one");
  };

  it("sends the server the new script, and says in the review that the site stays up", async () => {
    const s = open();
    await upgrade(s);
    expect(await s.view()).toMatchObject({ stage: "review", review: { inPlace: true, replacesMachine: false, create: [], change: [{ label: "DraftMesh on the server", count: 1 }] } });
    await apply(s);
    expect(s.scripts).toEqual(["the new script"]);
    // The same server, so its key stays pinned until it shows another one.
    expect(s.log.filter((line) => line.startsWith("apply"))).toEqual(["apply ssh=203.0.113.7/32"]);
    expect(s.saved.get("one")).toMatchObject({ ready: true, installDue: null, releaseCommit: NEWER });
    expect(JSON.stringify([s.views, [...s.saved.values()]])).not.toContain("the new script");
  });

  it("opens remote access for it and closes it again", async () => {
    const s = open({ sshCidr: "" });
    await upgrade(s);
    await apply(s);
    expect(s.log.filter((line) => line.startsWith("apply"))).toEqual(["apply ssh=203.0.113.7/32", "apply ssh=closed"]);
    expect(s.saved.get("one")).toMatchObject({ ready: true, installDue: null, sshCidr: "" });
  });

  it("goes on after a failure and a restart of the app, and closes remote access then", async () => {
    const s = open({ sshCidr: "" });
    await upgrade(s);
    s.world.broken = true;
    await apply(s);
    expect(s.saved.get("one")).toMatchObject({ ready: false, installDue: { closes: true }, sshCidr: "203.0.113.7/32" });
    expect(await s.view()).toMatchObject({ updating: true, error: { title: "The installation failed." } });

    const again = open(s.saved.get("one")!);
    again.deps.terraform.plan = async (run) => (again.runs.push(run), [change("digitalocean_firewall", "update")]);
    await again.manager.idle("one");
    expect(again.scripts).toEqual(["the new script"]);
    expect(again.saved.get("one")).toMatchObject({ ready: true, installDue: null, sshCidr: "" });
  });

  it("gives way to a new server when the user asks for one", async () => {
    const s = open();
    await upgrade(s);
    s.world.broken = true;
    await apply(s);
    s.world.broken = false;
    expect((await s.manager.plan("one", true)).ok).toBe(true);
    await s.manager.idle("one");
    expect(s.runs.at(-1)!.replace).toBe("digitalocean_droplet.this");
    expect(await s.view()).toMatchObject({ review: { inPlace: false, replacesMachine: true, change: [{ label: "Server", count: 1 }] } });
    await apply(s);
    // It runs the script by itself.
    expect(s.scripts).toEqual(["the new script", undefined]);
    expect(s.saved.get("one")).toMatchObject({ ready: true, installDue: null });
  });

  it("does not promise a site that stays up when the server gets another size", async () => {
    const s = open();
    const { plan } = s.deps.terraform;
    s.deps.terraform.plan = async (run, onEvent) => [change("digitalocean_droplet", "update"), ...(await plan(run, onEvent))];
    await upgrade(s);
    // Other things of the server change without a restart, such as Google's copy of the script.
    expect((await s.view()).review).toMatchObject({ inPlace: true, resizes: false });
    await s.manager.discardPlan("one");
    await s.manager.saveSettings("one", input({ size: "s-4vcpu-8gb" }));
    await s.manager.plan("one");
    await s.manager.idle("one");
    expect((await s.view()).review).toMatchObject({ resizes: true });
  });

  it("offers no new server where there is none to replace", async () => {
    for (const over of [OWN, NOTHING, { off: "off" as const }]) expect(problem(await open(over).manager.plan("one", true))).toContain("no server to replace");
  });

  it("needs no click on staging, also when remote access is closed", async () => {
    const s = open({ sshCidr: "", environment: "staging" });
    expect(await s.manager.updateAfterChecks("one", NEWER, "staging")).toEqual({ ok: true, value: { state: "deploying", why: null } });
    await s.manager.idle("one");
    expect(s.saved.get("one")).toMatchObject({ releaseCommit: NEWER, ready: true, sshCidr: "" });
  });
});

describe("an update after the checks passed", () => {
  const staging = (over: Partial<DeploymentRecord> = {}) => record({ environment: "staging", ...over });
  const REPLACED = [change("digitalocean_droplet", "replace"), change("digitalocean_reserved_ip_assignment", "replace"), change("digitalocean_firewall", "update")];
  const open = (over: Partial<DeploymentRecord> = {}, plan = REPLACED) => {
    const s = setup([staging(over)], { releaseCommit: NEWER });
    s.state.plan = plan;
    return s;
  };

  it("looks at the source and its checks", async () => {
    const s = setup([staging()]);
    expect(await s.manager.lookForUpdate("one")).toEqual({ ok: true, value: { checks: "current", commit: COMMIT } });
    s.state.source.found = NEWER;
    s.state.checks = "running";
    expect(await s.manager.lookForUpdate("one")).toEqual({ ok: true, value: { checks: "running", commit: NEWER } });
    expect((await s.view()).upgradeAvailable).toBe(true);
  });

  it("is deployed without a click on staging", async () => {
    const s = open();
    expect(await s.manager.updateAfterChecks("one", NEWER, "staging")).toEqual({ ok: true, value: { state: "deploying", why: null } });
    await s.manager.idle("one");
    expect(s.saved.get("one")).toMatchObject({ releaseCommit: NEWER, applied: true });
    expect(s.log).toContain("apply");
  });

  it.each([
    ["production", { environment: "production" as const }, null],
    ["a deployment without a label", { environment: null }, null],
    ["a label that is another one now", { environment: "dev" as const }, "staging" as const],
  ])("waits for a person on %s", async (_, over, alone) => {
    const s = open(over);
    expect(await s.manager.updateAfterChecks("one", NEWER, alone)).toEqual({ ok: true, value: { state: "waits", why: null } });
    await s.manager.idle("one");
    expect(s.log).not.toContain("apply");
    expect((await s.view()).stage).toBe("review");
    // Asked again for the same version: nothing new. A newer one takes its place.
    const plans = s.runs.length;
    expect(await s.manager.updateAfterChecks("one", NEWER, alone)).toMatchObject({ value: { state: "waits" } });
    expect(s.runs).toHaveLength(plans);
    s.state.source.commit = "e".repeat(40);
    expect(await s.manager.updateAfterChecks("one", "e".repeat(40), alone)).toMatchObject({ value: { state: "waits" } });
    await s.manager.idle("one");
    expect(s.runs.at(-1)!.vars.commit).toBe("e".repeat(40));
    expect((await s.manager.apply("one")).ok).toBe(true);
    await s.manager.idle("one");
    expect(s.saved.get("one")!.releaseCommit).toBe("e".repeat(40));
  });

  it.each([
    ["deletes something", [...REPLACED, change("digitalocean_volume", "delete")]],
    ["replaces the disk", [...REPLACED, change("digitalocean_volume", "replace")]],
    ["changes a database", [...REPLACED, change("aws_db_instance", "update")]],
    ["makes a server where none is left", [change("digitalocean_droplet", "create")]],
    ["replaces the data server", [{ address: "digitalocean_droplet.data_server[0]", type: "digitalocean_droplet", action: "replace" as const }]],
    ["changes an address record", [...REPLACED, change("digitalocean_record", "update")]],
  ])("waits for a person when the plan %s", async (_, plan) => {
    const s = open({}, plan);
    expect(await s.manager.updateAfterChecks("one", NEWER, "staging")).toMatchObject({ value: { state: "waits", why: expect.stringContaining("more than") } });
    await s.manager.idle("one");
    expect(s.log).not.toContain("apply");
  });

  it("waits for a person when the version may be older, or comes from elsewhere", async () => {
    for (const ahead of [false, null]) {
      const s = open();
      s.state.ahead = ahead;
      expect(await s.manager.updateAfterChecks("one", NEWER, "staging")).toMatchObject({ value: { state: "waits", why: expect.stringContaining("may lack") } });
      await s.manager.idle("one");
      expect(s.log).not.toContain("apply");
    }
    const s = open();
    s.state.source.branch = "other";
    expect(await s.manager.updateAfterChecks("one", NEWER, "staging")).toMatchObject({ value: { state: "waits", why: expect.stringContaining("another repository") } });
    await s.manager.idle("one");
    expect(s.log).not.toContain("apply");
  });

  it("installs only the version whose checks passed", async () => {
    const s = open();
    expect(problem(await s.manager.updateAfterChecks("one", "e".repeat(40), "staging"))).toContain("newer version by now");
    expect(s.runs).toEqual([]);
  });

  it("leaves a person's plan and edits alone", async () => {
    const s = open();
    await s.manager.saveSettings("one", input({ size: "s-4vcpu-8gb" }));
    expect(problem(await s.manager.updateAfterChecks("one", NEWER, "staging"))).toContain("nobody has deployed");
    await s.manager.discardPlan("one");
    await s.manager.upgrade("one");
    await s.manager.idle("one");
    expect(problem(await s.manager.updateAfterChecks("one", NEWER, "staging"))).toContain("waits for a person");
    expect((await s.view()).stage).toBe("review");
    expect(s.log).not.toContain("apply");
  });

  it("does nothing to a deployment that is off or half-way", async () => {
    expect(problem(await open({ off: "off" }).manager.updateAfterChecks("one", NEWER, "staging"))).toContain("turned off");
    expect(problem(await open({ applied: false }).manager.updateAfterChecks("one", NEWER, "staging"))).toContain("not finished");
  });
});

describe("dev, staging and production", () => {
  const STAGED = "d".repeat(40);
  const production = (over: Partial<DeploymentRecord> = {}) => record({ environment: "production", ...over });
  const staging = (over: Partial<DeploymentRecord> = {}) =>
    record({ id: "two", environment: "staging", releaseCommit: STAGED, settings: input({ domain: "docs.staging.example.com", name: "draftmesh-staging" }), ...over });

  it("labels a new server, also in the name the provider shows", async () => {
    const { manager } = setup();
    const made = [await manager.create("aws", "draftmesh", "production"), await manager.create("aws", "draftmesh", "staging"), await manager.create("aws", "draftmesh", "staging")];
    expect(made.map((r) => r.ok && [r.value.environment, r.value.settings.name])).toEqual([
      ["production", "draftmesh-prod"], ["staging", "draftmesh-staging"], ["staging", "draftmesh-staging-2"],
    ]);
  });

  it("changes a label without touching the server", async () => {
    const s = setup([record()]);
    expect(await s.manager.setEnvironment("one", "production")).toEqual({ ok: true, value: null });
    expect(s.saved.get("one")!.environment).toBe("production");
    expect(await s.view()).toMatchObject({ environment: "production", stage: "ready" });
    expect(s.runs).toEqual([]);
    await s.manager.setEnvironment("one", null);
    expect((await s.view()).environment).toBeNull();
  });

  it("updates production to exactly what staging runs, not to the newest", async () => {
    const s = setup([production(), staging()], { releaseCommit: NEWER });
    expect(await s.manager.promote("one", "two")).toEqual({ ok: true, value: null });
    await s.manager.idle("one");
    expect(s.runs[0]!.vars.commit).toBe(STAGED);
    expect(s.saved.get("one")!.releaseCommit).toBe(COMMIT);
    await s.manager.apply("one");
    await s.manager.idle("one");
    expect(s.saved.get("one")).toMatchObject({ releaseCommit: STAGED, environment: "production", ready: true });
    expect(s.saved.get("two")).toEqual(staging());
  });

  it("follows staging to its repository, with the token to read it", async () => {
    const fork = "https://github.com/acme/draftmesh_oss";
    const s = setup([production(), staging({ repository: fork, branch: "release", privateRepository: true })]);
    expect(problem(await s.manager.promote("one", "two"))).toContain("access token");
    s.secrets.set("two", { ...s.secrets.get("two"), gitToken: "fake-git-token" });
    expect((await s.manager.promote("one", "two")).ok).toBe(true);
    await s.manager.idle("one");
    expect(s.runs[0]!.vars.commit).toBe(STAGED);
    await s.manager.apply("one");
    await s.manager.idle("one");
    expect(s.saved.get("one")).toMatchObject({ repository: fork, branch: "release", privateRepository: true, releaseCommit: STAGED });
    expect(s.secrets.get("one")!.gitToken).toBe("fake-git-token");
  });

  it.each<[string, Partial<DeploymentRecord>, Partial<DeploymentRecord>, string]>([
    ["a server that is not production", { environment: null }, {}, "can't be updated"],
    ["a production server with an image of the user's own", { settings: input({ image: { kind: "custom", image: "example.com/a:1" } }) }, {}, "can't be updated"],
    ["a server that is not labelled staging", {}, { environment: "dev" }, "not a staging server"],
    ["another product", {}, { product: "deployer" }, "not a staging server"],
    ["a staging server that is not ready", {}, { ready: false }, "not ready"],
    ["the same version", {}, { releaseCommit: COMMIT }, "same version"],
  ])("refuses %s", async (_name, one, two, why) => {
    const s = setup([production(one), staging(two)]);
    expect(problem(await s.manager.promote("one", "two"))).toContain(why);
    expect(s.runs).toEqual([]);
  });

  it("refuses to take production back, or to guess", async () => {
    const s = setup([production(), staging()]);
    s.state.ahead = false;
    expect(problem(await s.manager.promote("one", "two"))).toContain("changes that staging does not have");
    s.state.ahead = null;
    expect(problem(await s.manager.promote("one", "two"))).toContain("could not compare");
    expect(problem(await s.manager.promote("one", "one"))).toContain("not a staging server");
    expect(s.runs).toEqual([]);
    expect(await s.view()).toMatchObject({ stage: "ready", releaseCommit: COMMIT });
  });
});

describe("the source", () => {
  const FORK = "https://github.example.com/team/draftmesh";
  const FORK_TOKEN = "fake-repository-token";
  const token = (s: ReturnType<typeof setup>, run: number) => s.runs[run]!.env.TF_VAR_git_token;

  it("shows a new commit as an update, on every server", async () => {
    const s = setup([record(), record({ id: "two" })]);
    await s.manager.list();
    s.state.source.found = NEWER;
    expect(await s.manager.checkSource()).toMatchObject({ commit: NEWER });
    expect(s.views.slice(-2).map((v) => [v.id, v.releaseCommit, v.upgradeAvailable])).toEqual([["one", COMMIT, true], ["two", COMMIT, true]]);
  });

  it("moves a server to another repository with its next update, and no sooner", async () => {
    const s = setup([record()]);
    s.state.source.found = NEWER;
    expect(await s.manager.saveSource({ repository: FORK, branch: "stable", token: FORK_TOKEN })).toMatchObject({ ok: true, value: { token: "saved" } });
    expect(JSON.stringify([await s.manager.source(), s.views])).not.toContain(FORK_TOKEN);
    expect(await s.view()).toMatchObject({ repository: REPOSITORY, releaseCommit: COMMIT, upgradeAvailable: true });

    // A change of the firewall leaves everything else as the server was set up.
    s.state.plan = [change("digitalocean_firewall", "update")];
    expect((await s.manager.setSsh("one", false)).ok).toBe(true);
    expect(token(s, 0)).toBeUndefined();

    s.state.plan = [change("digitalocean_droplet", "replace")];
    await s.manager.upgrade("one");
    await s.manager.idle("one");
    expect(token(s, 1)).toBe(FORK_TOKEN);
    expect(s.runs[1]!.redact).toContain(FORK_TOKEN);
    expect(JSON.stringify(s.runs[1]!.vars)).not.toContain(FORK_TOKEN);
    expect(s.saved.get("one")).toMatchObject({ repository: REPOSITORY, privateRepository: false });
    await s.manager.apply("one");
    await s.manager.idle("one");
    expect(s.saved.get("one")).toMatchObject({ repository: FORK, branch: "stable", releaseCommit: NEWER, privateRepository: true });
    expect(JSON.stringify(s.saved.get("one"))).not.toContain(FORK_TOKEN);
    expect(s.secrets.get("one")!.gitToken).toBe(FORK_TOKEN);
  });

  it("keeps a server's token through a change of the firewall, and takes the newer one for a deployment", async () => {
    const s = setup([record({ repository: FORK, privateRepository: true })]);
    Object.assign(s.secrets.get("one")!, { gitToken: "fake-old-token" });
    Object.assign(s.state.source, { repository: FORK, token: FORK_TOKEN });
    s.state.plan = [change("digitalocean_firewall", "update")];
    await s.manager.setSsh("one", false);
    expect(token(s, 0)).toBe("fake-old-token");
    s.state.plan = [change("digitalocean_droplet", "replace")];
    await s.manager.plan("one");
    await s.manager.idle("one");
    expect(token(s, 1)).toBe(FORK_TOKEN);
    expect(s.secrets.get("one")!.gitToken).toBe("fake-old-token");
  });

  it("plans nothing without the token a server needs", async () => {
    const s = setup([record({ repository: FORK, privateRepository: true })]);
    expect(problem(await s.manager.plan("one"))).toContain("access token");
    Object.assign(s.state.source, { repository: FORK, lost: true });
    expect(problem(await s.manager.plan("one"))).toContain("No token");
    expect(s.log).toEqual([]);
    expect((await s.view()).stage).toBe("ready");
  });

  it("deploys a draft with the newest commit, and says so when there is none", async () => {
    const s = setup();
    const id = await draft(s);
    Object.assign(s.state.source, { commit: null });
    expect(problem(await s.manager.plan(id))).toContain("No commit");
    Object.assign(s.state.source, { commit: NEWER, repository: FORK });
    await deploy(s, id);
    expect(s.saved.get(id)).toMatchObject({ releaseCommit: NEWER, repository: FORK, ready: true });
  });

  it("does not read it for a custom image", async () => {
    const s = setup([record({ settings: input({ image: { kind: "custom", image: "registry.example.com/d:1" } }) })]);
    Object.assign(s.state.source, { commit: null, lost: true });
    expect((await s.manager.plan("one")).ok).toBe(true);
    await s.manager.idle("one");
  });
});

describe("another repository or branch for one server", () => {
  const FORK = "https://github.example.com/team/draftmesh";
  const FORK_TOKEN = "fake-repository-token";
  const release = { repository: REPOSITORY, branch: "release/1.x" };
  const ask = async (s: ReturnType<typeof setup>, ...[input, older]: [Parameters<typeof s.manager.switchSource>[1], boolean?]) => {
    const result = await s.manager.switchSource("one", input, older);
    await s.manager.idle("one");
    return result;
  };
  const apply = async (s: ReturnType<typeof setup>) => {
    expect((await s.manager.apply("one")).ok).toBe(true);
    await s.manager.idle("one");
  };
  const start = (records = [record()]) => {
    const s = setup(records);
    s.state.branches = { [`${REPOSITORY} release/1.x`]: NEWER };
    s.state.plan = [change("digitalocean_droplet", "replace")];
    return s;
  };

  it("deploys it again from there, and takes updates from there afterwards, for that server only", async () => {
    const s = start([record(), record({ id: "two" })]);
    expect((await ask(s, release)).ok).toBe(true);
    expect(await s.view()).toMatchObject({
      stage: "review", branch: "main", ownSource: null,
      review: { replacesMachine: true, source: { from: { branch: "main", commit: COMMIT }, to: { ...release, commit: NEWER }, older: false } },
    });
    expect(s.runs[0]!.vars.commit).toBe(NEWER);
    await apply(s);
    expect(s.saved.get("one")).toMatchObject({ ...release, releaseCommit: NEWER, ownSource: true, ready: true });
    expect(await s.view()).toMatchObject({ ...release, upgradeAvailable: false, ownSource: { ...release, commit: NEWER, token: "none" } });
    expect(s.saved.get("two")).toMatchObject({ branch: "main", ownSource: false });

    // The product moves on, which is nothing to this server.
    s.state.source.found = "c".repeat(40);
    await s.manager.checkSource();
    expect([(await s.view()).upgradeAvailable, (await s.view("two")).upgradeAvailable]).toEqual([false, true]);
    // A security fix on the release branch is.
    const fix = "d".repeat(40);
    s.state.branches[`${REPOSITORY} release/1.x`] = fix;
    await s.manager.checkSource();
    expect((await s.view()).upgradeAvailable).toBe(true);
    await s.manager.upgrade("one");
    await s.manager.idle("one");
    expect((await s.view()).review!.source).toBeNull();
    await apply(s);
    expect(s.saved.get("one")).toMatchObject({ ...release, releaseCommit: fix, ownSource: true });
    expect((await s.view()).upgradeAvailable).toBe(false);
  });

  it("finds its source again after a restart, with the token", async () => {
    const s = start([record({ repository: FORK, branch: "stable", privateRepository: true, ownSource: true })]);
    Object.assign(s.secrets.get("one")!, { gitToken: FORK_TOKEN });
    Object.assign(s.state, { branches: { [`${FORK} stable`]: NEWER }, wants: FORK_TOKEN });
    expect(await s.view()).toMatchObject({ upgradeAvailable: false, ownSource: { repository: FORK, token: "saved" } });
    await s.manager.checkSource();
    expect(await s.view()).toMatchObject({ upgradeAvailable: true, ownSource: { problem: null } });
    expect(JSON.stringify(s.views)).not.toContain(FORK_TOKEN);
    // Another branch there needs no new token.
    s.state.branches[`${FORK} next`] = "c".repeat(40);
    expect((await ask(s, { repository: FORK, branch: "next" })).ok).toBe(true);
    expect(s.runs[0]!.env.TF_VAR_git_token).toBe(FORK_TOKEN);
  });

  it("keeps the token of another repository out of everything but the server's own secrets", async () => {
    const s = start();
    Object.assign(s.state, { branches: { [`${FORK} stable`]: NEWER }, wants: FORK_TOKEN });
    expect(await ask(s, { repository: FORK, branch: "stable" })).toMatchObject({ ok: false });
    expect((await ask(s, { repository: FORK, branch: "stable", token: FORK_TOKEN })).ok).toBe(true);
    await apply(s);
    expect(s.secrets.get("one")!.gitToken).toBe(FORK_TOKEN);
    expect(s.saved.get("one")).toMatchObject({ repository: FORK, privateRepository: true, ownSource: true });
    expect(JSON.stringify([s.views, [...s.saved.values()], s.runs.map((run) => run.vars)])).not.toContain(FORK_TOKEN);
  });

  it.each([[false, "does not have everything"], [null, "could not find out"]])("asks first when the branch may be older than the server (%s)", async (ahead, why) => {
    const s = start();
    s.state.ahead = ahead;
    const refused = await ask(s, release);
    expect(refused).toMatchObject({ ok: false, fields: { older: expect.stringContaining(why) } });
    expect(s.runs).toEqual([]);
    expect(await s.view()).toMatchObject({ stage: "ready", canDiscard: false });
    expect((await ask(s, release, true)).ok).toBe(true);
    expect((await s.view()).review!.source).toMatchObject({ older: true });
  });

  it("leaves everything as it was when the plan is dropped", async () => {
    const s = start();
    await ask(s, release);
    expect((await s.manager.discardPlan("one")).ok).toBe(true);
    expect(await s.view()).toMatchObject({ stage: "ready", branch: "main", ownSource: null, canDiscard: false });
    expect(s.saved.get("one")).toMatchObject({ branch: "main", ownSource: false });
  });

  it("changes only where updates come from when the same version is there", async () => {
    const s = start();
    s.state.branches[`${REPOSITORY} release/1.x`] = COMMIT;
    s.state.ahead = null;
    s.state.plan = [];
    expect((await ask(s, release)).ok).toBe(true);
    expect(s.log).not.toContain("apply");
    expect(s.saved.get("one")).toMatchObject({ ...release, releaseCommit: COMMIT, ownSource: true });
    expect(await s.view()).toMatchObject({ stage: "ready", ownSource: release });
  });

  it("goes back to the source of the product", async () => {
    const s = start([record({ ...release, ownSource: true })]);
    s.state.source.commit = NEWER;
    expect((await s.view()).upgradeAvailable).toBe(false);
    expect((await ask(s, "common")).ok).toBe(true);
    await apply(s);
    expect(s.saved.get("one")).toMatchObject({ branch: "main", releaseCommit: NEWER, ownSource: false });
    expect((await s.view()).ownSource).toBeNull();
    expect(problem(await ask(s, "common"))).toContain("already");
  });

  it("refuses what can't be read, and a server with an image of the user's own", async () => {
    const s = start();
    expect(problem(await ask(s, { repository: REPOSITORY, branch: "gone" }))).toContain('no branch "gone"');
    expect(await ask(s, { repository: "nonsense", branch: "main" })).toMatchObject({ ok: false, fields: { repository: expect.any(String) } });
    const custom = setup([record({ settings: input({ image: { kind: "custom", image: "example.com/a:1" } }) })]);
    expect(problem(await ask(custom, release))).toContain("image that you chose");
    expect([...s.runs, ...custom.runs]).toEqual([]);
  });

  it("is followed by production when that is updated to what staging runs", async () => {
    const s = start([record({ environment: "production" }), record({ id: "two", environment: "staging", ...release, releaseCommit: NEWER, ownSource: true })]);
    expect((await s.manager.promote("one", "two")).ok).toBe(true);
    await s.manager.idle("one");
    await apply(s);
    expect(s.saved.get("one")).toMatchObject({ ...release, releaseCommit: NEWER, ownSource: true });
    expect(await s.view()).toMatchObject({ upgradeAvailable: false, ownSource: release });
  });
});

describe("another repository or branch for a new server", () => {
  const FORK = "https://github.example.com/team/draftmesh";
  const FORK_TOKEN = "fake-repository-token";
  const fork = { repository: FORK, branch: "stable", token: FORK_TOKEN };
  const start = () => {
    const s = setup();
    Object.assign(s.state, { branches: { [`${FORK} stable`]: NEWER }, wants: FORK_TOKEN });
    return s;
  };

  it("is where it is built from and gets its updates from, whatever the product does", async () => {
    const s = start();
    const id = await draft(s);
    expect((await s.manager.switchSource(id, fork)).ok).toBe(true);
    expect(s.runs).toEqual([]);
    expect(await s.view(id)).toMatchObject({ repository: FORK, branch: "stable", ownSource: { repository: FORK, token: "saved" } });
    // Both move on before the first deployment.
    const first = "c".repeat(40);
    s.state.branches[`${FORK} stable`] = first;
    s.state.source.found = "e".repeat(40);
    await s.manager.checkSource();
    await deploy(s, id);
    expect(s.saved.get(id)).toMatchObject({ repository: FORK, releaseCommit: first, privateRepository: true, ownSource: true, ready: true });
    expect((await s.view(id)).upgradeAvailable).toBe(false);
    s.state.branches[`${FORK} stable`] = "d".repeat(40);
    await s.manager.checkSource();
    expect((await s.view(id)).upgradeAvailable).toBe(true);
  });

  it("can be chosen from the start, and keeps its token secret", async () => {
    const s = start();
    const created = await s.manager.create("digitalocean", "draftmesh", "staging", fork);
    expect(created.ok && created.value).toMatchObject({ repository: FORK, branch: "stable", environment: "staging", ownSource: { repository: FORK, token: "saved" } });
    const { id } = (created as { value: { id: string } }).value;
    expect(s.saved.get(id)).toMatchObject({ releaseCommit: NEWER, ownSource: true, privateRepository: true });
    expect(s.secrets.get(id)!.gitToken).toBe(FORK_TOKEN);
    expect(JSON.stringify([created, s.views, [...s.saved.values()]])).not.toContain(FORK_TOKEN);
  });

  it("adds nothing when it can't be read", async () => {
    const s = start();
    expect(problem(await s.manager.create("aws", "draftmesh", undefined, { ...fork, branch: "gone" }))).toContain('no branch "gone"');
    expect(await s.manager.create("aws", "draftmesh", undefined, { repository: "nonsense", branch: "main" })).toMatchObject({ ok: false, fields: { repository: expect.any(String) } });
    expect(await s.manager.list()).toEqual([]);
    expect([...s.saved.keys(), ...s.secrets.keys()]).toEqual([]);
  });

  it("can go back to the product's until it is deployed, which forgets the token", async () => {
    const s = start();
    const created = await s.manager.create("digitalocean", "draftmesh", undefined, fork);
    const { id } = (created as { value: { id: string } }).value;
    expect(problem(await s.manager.switchSource(id, { ...fork, branch: "gone" }))).toContain('no branch "gone"');
    expect(await s.view(id)).toMatchObject({ branch: "stable" });
    expect((await s.manager.switchSource(id, "common")).ok).toBe(true);
    expect(await s.view(id)).toMatchObject({ repository: REPOSITORY, branch: "main", ownSource: null });
    expect(s.saved.get(id)).toMatchObject({ releaseCommit: COMMIT, ownSource: false, privateRepository: false });
    expect(s.secrets.get(id)?.gitToken || "").toBe("");
  });
});

describe("a Deployer as a deployment", () => {
  it("has a name of its own, and goes the same way", async () => {
    const s = setup();
    const created = await s.manager.create("aws", "deployer");
    expect(created.ok && created.value).toMatchObject({ product: "deployer", settings: { name: "draftmesh-deployer", allowedNetworks: [], answers: {} } });
    expect(created.ok && created.value.repository).toBe(DEPLOYER_REPOSITORY);
  });

  it("from before it had a repository of its own moves there with its next update, and keeps its version until then", async () => {
    const s = setup([record({ product: "deployer" })]);
    await s.manager.plan("one");
    await s.manager.idle("one");
    expect(s.state.prepared.at(-1)).toMatchObject({ repository: REPOSITORY, releaseCommit: COMMIT });
    s.state.source.commit = NEWER;
    expect((await s.view()).upgradeAvailable).toBe(true);
    await s.manager.upgrade("one");
    await s.manager.idle("one");
    expect(s.state.prepared.at(-1)).toMatchObject({ repository: DEPLOYER_REPOSITORY, releaseCommit: NEWER });
  });

  it("is not paid for when the repository can't build one", async () => {
    const s = setup([record({ ...NOTHING, product: "deployer" })]);
    s.state.hasDeployer = false;
    await s.manager.plan("one");
    await s.manager.idle("one");
    expect(await s.view()).toMatchObject({ stage: "failed", hasResources: false, error: { title: expect.stringContaining("does not contain the Deployer") } });
    expect(s.runs).toEqual([]);
    // GitHub could not say, which is no reason to stop.
    s.state.hasDeployer = null;
    await s.manager.plan("one");
    await s.manager.idle("one");
    expect((await s.view()).stage).toBe("review");
  });
});

it("a Deployer server never speaks of the reader's computer", async () => {
  const s = setup([record()], { edition: "server" });
  s.deps.finisher.setupLink = async () => { throw boom("This computer cannot sign in."); };
  s.state.ip = "203.0.113.99";
  const text = problem(await s.manager.renewSetupLink("one"));
  expect(text).toContain("The Deployer's server cannot sign in.");
  expect(text).toContain("Allow the Deployer");
  expect(text).not.toMatch(/this computer/i);
});

describe("destroy", () => {
  it("needs the exact address, then deletes, cleans up and leaves the list", async () => {
    const s = setup([record()]);
    for (const wrong of ["", "docs.example.co", "DOCS.example.com", `${DOMAIN} `]) {
      expect(problem(await s.manager.destroy("one", wrong))).toContain("does not match");
    }
    expect(s.log).toEqual([]);
    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
    expect(s.log).toEqual([
      "discard", "save resources=true applied=false ready=true ssh=203.0.113.7/32", "destroy", "cleanup",
      "save resources=false applied=false ready=false ssh=closed", "remove folder",
    ]);
    expect(s.removed).toEqual(["one"]);
    expect(await s.manager.list()).toEqual([]);
    expect(s.views.at(-1)!.stage).toBe("removing");
  });

  it("keeps the record when it fails", async () => {
    const s = setup([record()]);
    s.deps.terraform.destroy = async (_run, _onEvent, beforeChange) => {
      await beforeChange(); 
      throw boom("Not everything could be removed.");
    };
    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
    expect(await s.view()).toMatchObject({ stage: "failed", hasResources: true, canAbandon: false, error: { title: "Not everything could be removed." } });
    expect(s.saved.get("one")!.hasResources).toBe(true);
    expect(s.removed).toEqual([]);
  });

  it("stops the user's own server and never runs Terraform on it", async () => {
    const s = setup([record({ target: "server", server: { host: "a.example.com", port: 22, user: "root" } })]);
    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
    expect(s.log).toContain("stop server");
    expect(s.log).not.toContain("destroy");
    expect(s.removed).toEqual(["one"]);
  });
});

describe("the account behind the sign-in details", () => {
  const OTHER = { accountId: "id-other", accountLabel: "Someone else" };

  it("is compared by its id, not by how it is named", async () => {
    const s = setup([record()]);
    s.state.account = { accountId: "id-acme", accountLabel: "Acme (new user)" };
    expect((await s.manager.connect("one", cloud(), false)).ok).toBe(true);
    expect(s.saved.get("one")).toMatchObject({ accountId: "id-acme", accountLabel: "Acme (new user)" });
    s.state.account = { accountId: "id-other", accountLabel: "Acme (new user)" };
    expect(problem(await s.manager.connect("one", cloud(), false))).toContain("different account");
  });

  it.each<[string, string, string, boolean]>([
    ["the same label", "Acme", "Acme", true],
    ["the same account number", "Account 123456789012 (user/a)", "Account 123456789012 (assumed-role/b/c)", true],
    ["another account number", "Account 123456789013 (user/a)", "Account 123456789012 (user/a)", false],
    ["another label", "Acme", "Someone else", false],
  ])("adopts the id for a record from before there were ids: %s", async (_what, accountLabel, now, same) => {
    const s = setup([record({ accountId: null, accountLabel })]);
    s.state.account = { accountId: "123456789012", accountLabel: now };
    expect((await s.manager.connect("one", cloud(), false)).ok).toBe(same);
    expect(s.saved.get("one")!.accountId).toBe(same ? "123456789012" : null);
    s.state.plan = [change("digitalocean_firewall", "update")];
    expect((await s.manager.setSsh("one", true)).ok).toBe(same);
    expect(s.log.includes("apply")).toBe(same);
  });

  it("is checked again before a plan, a firewall change and a delete", async () => {
    const s = setup([record()]);
    s.state.account = OTHER;
    expect(problem(await s.manager.setSsh("one", false))).toMatch(/different account.*"Acme".*"Someone else"/);
    expect(problem(await s.manager.destroy("one", DOMAIN))).toContain("different account");
    expect(await s.view()).toMatchObject({ stage: "ready", removalFailed: false });
    await s.manager.plan("one");
    await s.manager.idle("one");
    expect(await s.view()).toMatchObject({ stage: "failed", error: { title: "This is a different account." } });
    expect(s.log).not.toContain("plan");
    expect(s.log).not.toContain("destroy");
    expect(s.saved.has("one")).toBe(true);
  });

  it("is checked again before an apply, also for a deployment that has nothing yet", async () => {
    const s = setup();
    const id = await draft(s);
    await s.manager.plan(id);
    await s.manager.idle(id);
    const { account } = s.state;
    s.state.account = OTHER;
    expect(problem(await s.manager.apply(id))).toMatch(/different account.*connect again/);
    expect(await s.view(id)).toMatchObject({ stage: "review", hasResources: false });
    expect(s.log).not.toContain("apply");
    s.state.account = account;
    expect((await s.manager.apply(id)).ok).toBe(true);
    await s.manager.idle(id);
    expect((await s.view(id)).stage).toBe("ready");
  });
});

describe("a server's identity", () => {
  const known = { ...OWN, server: { host: "203.0.113.60", port: 22, user: "root" }, hostKey: "SHA256:shown" };

  it("is not asked about again while it stays the same", async () => {
    const s = setup([record(known)]);
    expect(await s.manager.connect("one", server(), false)).toMatchObject({ ok: true, value: { kind: "connected" } });
    expect(s.saved.get("one")!.hostKey).toBe("SHA256:shown");
  });

  it("is shown beside the earlier one when it changed, and replaced only once confirmed", async () => {
    const s = setup([record({ ...known, hostKey: "SHA256:pinned" })]);
    expect(await s.manager.connect("one", server(), false)).toEqual({
      ok: true, value: { kind: "confirmHostKey", fingerprint: "SHA256:shown", previous: "SHA256:pinned" },
    });
    expect(s.saved.get("one")!.hostKey).toBe("SHA256:pinned");
    await s.manager.connect("one", server({ acceptedFingerprint: "SHA256:shown" }), false);
    expect(s.saved.get("one")!.hostKey).toBe("SHA256:shown");
  });

  it("says nothing about an earlier one at another port", async () => {
    const s = setup([record({ ...known, hostKey: "SHA256:pinned" })]);
    expect(await s.manager.connect("one", server({ port: 2222 }), false)).toEqual({ ok: true, value: { kind: "confirmHostKey", fingerprint: "SHA256:shown" } });
  });
});

describe("one deployment per server", () => {
  it("is checked again at plan and at apply, for drafts connected earlier", async () => {
    const s = setup(["one", "two", "three"].map((id) => record({ ...OWN, ...NOTHING, id })));
    s.state.plan = [change("terraform_data")];
    await s.manager.plan("two");
    await s.manager.idle("two");
    await deploy(s, "one");
    expect(problem(await s.manager.apply("two"))).toContain("already runs another deployment");
    expect(problem(await s.manager.plan("three"))).toContain("already runs another deployment");
    expect(s.log.filter((l) => l === "apply")).toHaveLength(1);
  });
});

describe("the documents disk", () => {
  it("has a fixed size once an apply finished", async () => {
    const s = setup([record({ applied: false, ready: false })]);
    expect((await s.view()).diskFixed).toBe(true);
    for (const diskGb of [10, 40]) expect(await s.manager.saveSettings("one", input({ diskGb }))).toMatchObject({ ok: false, fields: { diskGb: expect.any(String) } });
  });

  it("can have another size after a first apply the provider refused", async () => {
    const s = setup();
    const id = await draft(s);
    await s.manager.saveSettings(id, input({ diskGb: 1000 }));
    const { apply } = s.deps.terraform;
    s.deps.terraform.apply = async () => { throw boom("Over your limit."); };
    await deploy(s, id);
    expect(await s.view(id)).toMatchObject({ stage: "failed", hasResources: true, diskFixed: false, canDiscard: false });
    expect((await s.manager.saveSettings(id, input({ diskGb: 20 }))).ok).toBe(true);
    s.deps.terraform.apply = apply;
    await deploy(s, id);
    expect(s.saved.get(id)).toMatchObject({ settings: { diskGb: 20 }, everApplied: true, deployedDns: { domain: DOMAIN, dnsZone: "" } });
    expect(await s.view(id)).toMatchObject({ stage: "ready", diskFixed: true });
  });

  it.each([true, false])("knows the deployed address of a record from before it was kept (applied: %s)", async (applied) => {
    const s = setup([record({ applied, everApplied: applied, deployedDns: null, settings: input({ dnsZone: "example.com" }) })]);
    await s.manager.saveSettings("one", input({ domain: "wiki.example.com", dnsZone: "example.com" }));
    await s.manager.plan("one");
    await s.manager.idle("one");
    expect(s.state.prepared.at(-1)).toMatchObject({
      settings: { domain: "wiki.example.com" }, deployedDns: applied ? { domain: DOMAIN, dnsZone: "example.com" } : null,
    });
  });

  it("keeps the last deployed address while a later apply fails", async () => {
    const s = setup([record()]);
    await s.manager.saveSettings("one", input({ domain: "wiki.example.com" }));
    const { apply } = s.deps.terraform;
    let during: DeploymentRecord | undefined;
    s.deps.terraform.apply = async () => {
      during = structuredClone(s.saved.get("one"));
      throw boom("Refused.");
    };
    await deploy(s, "one");
    // On record before Terraform starts, so that the next check knows whose DNS record it may find.
    const attemptedDns = [{ domain: "wiki.example.com", dnsZone: "" }];
    expect(during).toMatchObject({ attemptedDns });
    expect(s.saved.get("one")).toMatchObject({
      applied: false, everApplied: true, deployedDns: { domain: DOMAIN }, attemptedDns, settings: { domain: "wiki.example.com" },
    });

    // A second attempt elsewhere does not forget the first, whose record may still exist.
    await s.manager.saveSettings("one", input({ domain: "team.example.com" }));
    await deploy(s, "one");
    attemptedDns.push({ domain: "team.example.com", dnsZone: "" });
    expect(s.saved.get("one")!.attemptedDns).toEqual(attemptedDns);
    await s.manager.saveSettings("one", input({ domain: "wiki.example.com" }));

    s.deps.terraform.apply = apply;
    await deploy(s, "one");
    expect(s.state.prepared.at(-1)).toMatchObject({ attemptedDns, deployedDns: { domain: DOMAIN } });
    expect(s.saved.get("one")).toMatchObject({ applied: true, deployedDns: { domain: "wiki.example.com" }, attemptedDns: null });
  });
});

describe("a delete that stopped part-way", () => {
  it("is on record before it starts, and only another delete may follow", async () => {
    const s = setup([record()]);
    let before: DeploymentRecord | undefined;
    s.deps.terraform.destroy = async (_run, _onEvent, beforeChange) => {
      expect(s.saved.get("one")).toMatchObject({ removing: false, applied: true });
      await beforeChange();
      before = structuredClone(s.saved.get("one"));
      throw boom("Not everything could be removed.");
    };
    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
    expect(before).toMatchObject({ removing: true, applied: false, hasResources: true });

    const again = setup([s.saved.get("one")!]);
    for (const t of [s, again]) {
      expect(await t.view()).toMatchObject({ stage: "failed", removalFailed: true, canDiscard: false });
      for (const call of [
        () => t.manager.plan("one"), () => t.manager.upgrade("one"), () => t.manager.setSsh("one", true), () => t.manager.resume("one"),
        () => t.manager.renewSetupLink("one"), () => t.manager.saveSettings("one", input()),
      ]) expect(problem(await call())).toContain("being deleted");
      expect((await t.manager.apply("one")).ok).toBe(false);
      expect((await t.manager.discardPlan("one")).ok).toBe(false);
      expect((await t.manager.forget("one", true)).ok).toBe(false);
      expect((await t.manager.connect("one", cloud(), false)).ok).toBe(true);
      expect(await t.view()).toMatchObject({ stage: "failed", removalFailed: true });
      expect(t.log).not.toContain("plan");
    }
    expect((await again.manager.destroy("one", DOMAIN)).ok).toBe(true);
    await again.manager.idle("one");
    expect(again.removed).toEqual(["one"]);
  });

  it("does not count when it failed before anything was touched", async () => {
    const s = setup([record()]);
    s.deps.terraform.ensure = async () => { throw boom("Could not be downloaded."); };
    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
    expect(s.saved.get("one")).toMatchObject({ removing: false, applied: true });
    expect(await s.view()).toMatchObject({ stage: "ready", removalFailed: false, error: null, problem: { title: "Could not be downloaded." } });
  });

  it("can be given up for the user's own server only, and only after it failed", async () => {
    const s = setup([record(OWN)]);
    expect(problem(await s.manager.forget("one", true))).toContain("still has a server");
    s.deps.onboarding.stopServer = async (_target, _product, _key, beforeChange) => {
      await beforeChange();
      throw boom("DraftMesh could not be stopped.");
    };
    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
    // Also after a restart of the app.
    for (const t of [setup([s.saved.get("one")!]), s]) {
      expect(await t.view()).toMatchObject({ stage: "failed", removalFailed: true, canAbandon: true });
      expect(problem(await t.manager.forget("one"))).toContain("still has a server");
      expect(await t.manager.forget("one", true)).toEqual({ ok: true, value: null });
      expect(t.removed).toEqual(["one"]);
    }
  });
});

describe("a delete that failed before it changed anything", () => {
  const before = async () => { throw boom("Could not be prepared."); };
  const title = "Could not be prepared.";
  const follows = (s: ReturnType<typeof setup>) => {
    const reruns: boolean[] = [];
    s.deps.finisher.follow = ({ signal, rerunInstall }) => {
      reruns.push(rerunInstall);
      return new Promise((_done, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
    };
    return reruns;
  };

  it.each(["ready", "review", "failed finishing"])("leaves a cloud deployment as it was: %s", async (was) => {
    const s = setup([record({ ready: was !== "failed finishing", installFailed: was === "failed finishing" })]);
    let tries = 0;
    s.deps.finisher.follow = async () => { tries += 1; throw boom("No certificate."); };
    await s.manager.idle("one");
    await s.manager.saveSettings("one", input({ size: "s-4vcpu-8gb" }));
    if (was === "review") await s.manager.plan("one");
    await s.manager.idle("one");
    const [old, saved, tried] = [await s.view(), structuredClone(s.saved.get("one")), tries];
    s.deps.terraform.destroy = before;
    expect((await s.manager.destroy("one", DOMAIN)).ok).toBe(true);
    await s.manager.idle("one");
    expect(s.saved.get("one")).toEqual(saved);
    expect(await s.view()).toEqual({ ...old, ...(was === "review" ? { stage: "ready", review: null } : {}), problem: { title, hint: "Try again." } });
    expect((await s.view()).canAbandon).toBe(false);
    expect(problem(await s.manager.forget("one", true))).toContain("still has a server");
    // A failed delete must not run the installation again.
    expect(tries).toBe(tried);
    expect((await s.manager.plan("one")).ok).toBe(true);
    await s.manager.idle("one");
    expect((await s.view()).stage).toBe("review");
  });

  it("goes on following a machine that is not up yet", async () => {
    const s = setup([record({ ready: false })]);
    const reruns = follows(s);
    await vi.waitFor(() => expect(reruns).toHaveLength(1));
    s.deps.terraform.destroy = before;
    await s.manager.destroy("one", DOMAIN);
    await vi.waitFor(() => expect(reruns).toHaveLength(2));
    expect(await s.view()).toMatchObject({ stage: "finishing", problem: { title }, canAbandon: false });
    await s.manager.shutdown();
  });

  it("stays a stopped delete when an earlier one had begun", async () => {
    const s = setup([record({ removing: true, applied: false })]);
    s.deps.terraform.destroy = before;
    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
    expect(await s.view()).toMatchObject({ stage: "failed", removalFailed: true, canAbandon: false, error: { title } });
  });

  it("leaves the user's own server running, or lets it be given up", async () => {
    const s = setup([record(OWN)]);
    s.deps.onboarding.stopServer = before;
    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
    expect(s.saved.get("one")).toMatchObject({ removing: false, applied: true });
    expect(await s.view()).toMatchObject({ stage: "ready", removalFailed: false, canAbandon: true, error: null, problem: { title } });
    // Back to work: once something was deployed, that delete is history.
    s.state.plan = [change("terraform_data", "replace")];
    await deploy(s, "one");
    expect(await s.view()).toMatchObject({ stage: "ready", canAbandon: false });
    expect(problem(await s.manager.forget("one", true))).toContain("still has a server");

    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
    expect(problem(await s.manager.forget("one"))).toContain("still has a server");
    expect((await s.manager.forget("one", true)).ok).toBe(true);
    expect(s.removed).toEqual(["one"]);
    expect(s.saved.size).toBe(0);
  });

  it("can be given up while the app still follows the server, for good", async () => {
    const s = setup([record({ ...OWN, ready: false })]);
    let ended = false;
    s.deps.finisher.follow = ({ signal, onUpdate }) => new Promise((_done, reject) => signal.addEventListener("abort", () => {
      onUpdate(update({ installState: "failed" }));
      ended = true;
      reject(new Error("aborted"));
    }));
    s.deps.onboarding.stopServer = before;
    await s.manager.destroy("one", DOMAIN);
    await vi.waitFor(async () => expect(await s.view()).toMatchObject({ stage: "finishing", canAbandon: true }));
    ended = false;
    expect((await s.manager.forget("one", true)).ok).toBe(true);
    expect(ended).toBe(true);
    // Nothing saved after the folder is gone: that would bring it back.
    expect(s.log.at(-1)).toBe("remove folder");
    expect(s.saved.size).toBe(0);
  });
});

describe("a cloud deployment that is gone from the account", () => {
  const vanish = async (s: ReturnType<typeof setup>) => {
    s.deps.terraform.destroy = async () => { throw VANISHED; };
    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
  };

  it("can be removed from the list, but only when asked to give it up", async () => {
    const s = setup([record()]);
    expect((await s.view()).canAbandon).toBe(false);
    await vanish(s);
    expect(await s.view()).toMatchObject({ stage: "failed", removalFailed: true, canAbandon: true, error: { title: "Nothing was found." } });
    expect(problem(await s.manager.forget("one"))).toContain("still has a server");
    expect((await s.manager.connect("one", cloud(), false)).ok).toBe(true);
    expect((await s.view()).canAbandon).toBe(true);
    expect(await s.manager.forget("one", true)).toEqual({ ok: true, value: null });
    expect(s.removed).toEqual(["one"]);
  });

  it("no longer can when the next delete ends in another way, or the app was started again", async () => {
    const s = setup([record()]);
    await vanish(s);
    const again = setup([s.saved.get("one")!]);
    s.deps.terraform.destroy = async () => { throw boom("Offline."); };
    await s.manager.destroy("one", DOMAIN);
    await s.manager.idle("one");
    for (const t of [s, again]) {
      expect(await t.view()).toMatchObject({ stage: "failed", removalFailed: true, canAbandon: false });
      expect(problem(await t.manager.forget("one", true))).toContain("still has a server");
      expect(t.removed).toEqual([]);
    }
    await vanish(again);
    expect((await again.view()).canAbandon).toBe(true);
  });
});

describe("leaving changes", () => {
  const edited = input({ domain: "wiki.example.com" });
  const fails = async () => { throw boom("Refused."); };
  type Case = [string, Partial<DeploymentRecord>, (s: ReturnType<typeof setup>) => Promise<unknown>, boolean, string];

  it.each<Case>([
    ["a ready deployment", {}, async () => undefined, false, "ready"],
    ["the same settings saved again", {}, (s) => s.manager.saveSettings("one", input({ clientSecret: "" })), false, "ready"],
    ["edits to a ready deployment", {}, (s) => s.manager.saveSettings("one", edited), true, "ready"],
    ["a new client secret", {}, (s) => s.manager.saveSettings("one", input({ clientSecret: "new-fake-secret" })), true, "ready"],
    ["a review", {}, (s) => s.manager.plan("one"), true, "ready"],
    ["a failed plan", {}, (s) => (s.deps.terraform.plan = fails, s.manager.plan("one")), true, "ready"],
    ["a failed plan while finishing", { ready: false }, (s) => (s.deps.terraform.plan = fails, s.manager.plan("one")), true, "ready"],
    ["a failed plan after a failed apply", { applied: false }, (s) => (s.deps.terraform.plan = fails, s.manager.plan("one")), false, "failed"],
    ["a draft", NOTHING, (s) => s.manager.saveSettings("one", edited), false, "draft"],
    ["a draft's failed plan", NOTHING, (s) => (s.deps.terraform.plan = fails, s.manager.plan("one")), true, "draft"],
  ])("%s", async (_what, over, act, can, after) => {
    const s = setup([record(over)]);
    await s.manager.idle("one");
    await act(s);
    await s.manager.idle("one");
    expect((await s.view()).canDiscard).toBe(can);
    expect((await s.manager.discardPlan("one")).ok).toBe(can);
    await s.manager.idle("one");
    expect(await s.view()).toMatchObject({ stage: after, canDiscard: false });
    expect(s.log).not.toContain("set client secret");
  });

  it("while finishing keeps the one follow that runs", async () => {
    const s = setup([record({ ready: false })]);
    let follows = 0;
    s.deps.finisher.follow = ({ signal }) => {
      follows += 1;
      return new Promise((_done, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
    };
    await vi.waitFor(() => expect(follows).toBe(1));
    expect((await s.manager.discardPlan("one")).ok).toBe(false);
    await s.manager.saveSettings("one", edited);
    expect(await s.view()).toMatchObject({ stage: "finishing", canDiscard: true });
    expect((await s.manager.discardPlan("one")).ok).toBe(true);
    expect(await s.view()).toMatchObject({ stage: "finishing", canDiscard: false, settings: { domain: DOMAIN } });
    expect(follows).toBe(1);
    await s.manager.shutdown();
  });

  it("after finishing failed: refused without edits, accepted with them", async () => {
    const s = setup([record({ ready: false })]);
    s.deps.finisher.follow = async () => { throw boom("No certificate."); };
    await s.manager.idle("one");
    expect(await s.view()).toMatchObject({ stage: "failed", canDiscard: false });
    expect((await s.manager.discardPlan("one")).ok).toBe(false);
    await s.manager.saveSettings("one", edited);
    expect((await s.view()).canDiscard).toBe(true);
    expect((await s.manager.discardPlan("one")).ok).toBe(true);
    await s.manager.idle("one");
  });

  it("does not deploy WorkOS sign-in without a key, or on a release that may lack it", async () => {
    const workos = { signIn: { kind: "workos" as const, clientId: "x", organizationId: "", joinRole: "commenter" as const, authkitDomain: "", name: "" } };
    const s = setup([record()]);
    for (const clientSecret of [undefined, ""]) {
      expect(await s.manager.saveSettings("one", input({ ...workos, ...(clientSecret === undefined ? {} : { clientSecret }) })))
        .toMatchObject({ ok: false, fields: { clientSecret: expect.any(String) } });
    }
    expect((await s.manager.saveSettings("one", input({ ...workos, clientSecret: "new-fake-secret" }))).ok).toBe(true);
    // The key just given counts for a later edit.
    expect((await s.manager.saveSettings("one", input({ ...workos, size: "s-4vcpu-8gb" }))).ok).toBe(true);

    const lost = setup([record({ settings: input(workos) })]);
    expect(await lost.manager.plan("one")).toMatchObject({ ok: false, fields: { clientSecret: expect.any(String) } });

    const old = setup([record()], { releaseCommit: "b".repeat(40) });
    expect(await old.manager.saveSettings("one", input({ ...workos, clientSecret: "new-fake-secret" })))
      .toMatchObject({ ok: false, fields: { signIn: expect.stringContaining("Update it first") } });
  });

  describe("WorkOS addresses", () => {
    const signIn = { kind: "workos" as const, clientId: "x", organizationId: "", joinRole: "commenter" as const, authkitDomain: "", name: "" };
    const ADDED = `workos add https://${DOMAIN}/auth/callback https://${DOMAIN}/auth/login?signed_out=1`;
    const switched = async (over: object = {}) => {
      const s = setup([record()]);
      Object.assign(s.state, { plan: [change("digitalocean_droplet", "replace")] }, over);
      await s.manager.saveSettings("one", input({ signIn, clientSecret: "new-fake-secret" }));
      s.log.length = 0;
      await s.manager.plan("one");
      await s.manager.idle("one");
      return s;
    };

    it("are shown in the review and added before the server changes", async () => {
      const s = await switched();
      expect((await s.view()).review?.workos).toMatchObject({ add: [{ kind: "redirect" }, { kind: "signOut" }], byHand: [] });
      expect(s.log).toContain("workos check new-fake-secret");
      expect(s.log).not.toContain(ADDED);
      await s.manager.apply("one");
      await s.manager.idle("one");
      expect(s.log.filter((l) => l === ADDED || l === "apply")).toEqual([ADDED, "apply"]);

      // It has them now: a change of something else asks nothing. Another address does.
      s.log.length = 0;
      await s.manager.saveSettings("one", input({ signIn, size: "s-4vcpu-8gb" }));
      await s.manager.plan("one");
      await s.manager.idle("one");
      expect((await s.view()).review?.workos).toBeNull();
      expect(s.log.join()).not.toContain("workos");
      await s.manager.saveSettings("one", input({ signIn, domain: "wiki.example.com" }));
      await s.manager.plan("one");
      await s.manager.idle("one");
      expect((await s.view()).review?.workos?.add[0]?.uri).toBe("https://wiki.example.com/auth/callback");
    });

    it("leave the running server alone when WorkOS refuses them", async () => {
      const s = await switched();
      s.deps.workos.add = async () => { throw boom("WorkOS did not accept the API key."); };
      await s.manager.apply("one");
      await s.manager.idle("one");
      expect(s.log).not.toContain("apply");
      expect(await s.view()).toMatchObject({ stage: "failed", error: { title: "WorkOS did not accept the API key." } });
      expect(s.saved.get("one")).toMatchObject({ applied: true, ready: true, settings: { signIn: { kind: "builtin" } } });
    });

    it("do not hold up a deployment whose key may not look them up", async () => {
      const s = await switched({ workos: { add: [], byHand: ["redirect", "signOut"] } });
      expect((await s.view()).review?.workos?.byHand).toHaveLength(2);
      await s.manager.apply("one");
      await s.manager.idle("one");
      expect(s.log).toContain("apply");
      expect(s.log.join()).not.toContain("workos add");
    });
  });

  it("asks again for a lost client secret whose new value was dropped", async () => {
    const oidc = { signIn: { kind: "oidc" as const, issuer: "https://id.example.com", clientId: "x", name: "" } };
    const s = setup([record({ settings: input(oidc) })]);
    await s.manager.plan("one");
    await s.manager.saveSettings("one", input({ ...oidc, clientSecret: "new-fake-secret" }));
    expect((await s.manager.discardPlan("one")).ok).toBe(true);
    // An edit about something else says nothing about the secret.
    await s.manager.saveSettings("one", input({ ...oidc, size: "s-4vcpu-8gb" }));
    expect(await s.manager.plan("one")).toMatchObject({ ok: false, fields: { clientSecret: expect.any(String) } });
    expect(s.log).not.toContain("plan");
  });

  it("lets the user edit after the last checks before a plan failed", async () => {
    const s = setup([record(), record({ ...NOTHING, id: "two" })]);
    s.deps.targets.digitalocean.prepare = async () => { throw boom("The chosen DNS zone no longer exists."); };
    for (const id of ["one", "two"]) {
      await s.manager.plan(id);
      await s.manager.idle(id);
      expect((await s.view(id)).stage).toBe("failed");
      expect((await s.manager.saveSettings(id, input({ dnsZone: "" }))).ok).toBe(true);
      expect(await s.view(id)).toMatchObject({ stage: id === "one" ? "ready" : "draft", error: null });
    }
  });
});

describe("a request that failed", () => {
  it("stays in the view until the next operation", async () => {
    const s = setup([record()]);
    expect((await s.manager.setSsh("one", false)).ok).toBe(false);
    const title = "This would change more than the firewall, so nothing was changed.";
    expect(await s.view()).toMatchObject({ stage: "ready", error: null, problem: { title } });
    expect(s.views.at(-1)!.problem).toMatchObject({ title });

    s.state.plan = [change("digitalocean_firewall", "update")];
    expect((await s.manager.setSsh("one", false)).ok).toBe(true);
    expect((await s.view()).problem).toBeNull();
    await s.manager.renewSetupLink("one");
    expect((await s.view()).problem).toMatchObject({ title: expect.stringContaining("cannot reach") });
    await s.manager.openSite("one");
    expect(s.views.at(-1)!.problem).toBeNull();
    await s.manager.openSetupLink("one");
    expect((await s.view()).problem).toMatchObject({ title: "There is no setup link yet." });
  });
});

describe("an install that failed", () => {
  it("is run again on the next try, also after a restart, until it succeeded", async () => {
    const s = setup([record({ ready: false })]);
    const reruns: boolean[] = [];
    let state: "failed" | "done" = "failed";
    s.deps.finisher.follow = async ({ rerunInstall, onUpdate }) => {
      reruns.push(rerunInstall);
      onUpdate(update({ installState: "active", siteState: "pending" }));
      onUpdate(update({ installState: state, siteState: "pending" }));
      throw boom(state === "failed" ? "The installation failed." : "No certificate.");
    };
    await s.manager.idle("one");
    expect(s.saved.get("one")!.installFailed).toBe(true);
    state = "done";
    await s.manager.resume("one");
    await s.manager.idle("one");
    expect(s.saved.get("one")!.installFailed).toBe(false);
    await s.manager.resume("one");
    await s.manager.idle("one");
    expect(reruns).toEqual([false, true, false]);

    const again = setup([record({ ready: false, installFailed: true })]);
    const follow = vi.fn(again.deps.finisher.follow);
    again.deps.finisher.follow = follow;
    await again.manager.idle("one");
    expect(follow.mock.calls[0]![0].rerunInstall).toBe(true);
    expect(again.saved.get("one")).toMatchObject({ ready: true, installFailed: false });
  });

  it("is forgotten with the machine it was on", async () => {
    const s = setup([record({ ready: false, applied: false, installFailed: true })]);
    s.state.plan = [change("digitalocean_droplet", "replace")];
    const follow = vi.fn(s.deps.finisher.follow);
    s.deps.finisher.follow = follow;
    await deploy(s, "one");
    expect(follow.mock.calls[0]![0].rerunInstall).toBe(false);
  });
});

describe("the public address of the user's own server", () => {
  it.each<[string, string, string | null | Error, string[], string]>([
    ["what the server says", "192.168.1.10", "203.0.113.80", [], "203.0.113.80"],
    ["the address given", "203.0.113.60", null, [], "203.0.113.60"],
    ["the name looked up", "a.example.com", new Error("no answer"), ["203.0.113.61"], "203.0.113.61"],
    ["the name itself, rather than losing a finished install", "box.local", null, [], "box.local"],
  ])("is %s", async (_what, host, says, found, publicIp) => {
    const s = setup([record({ ...OWN, ...NOTHING, server: { host, port: 22, user: "root" } })], { resolve4: async () => found });
    s.deps.finisher.serverIpv4 = async () => {
      if (says instanceof Error) throw says;
      return says;
    };
    s.state.plan = [change("terraform_data")];
    await deploy(s, "one");
    expect(s.saved.get("one")).toMatchObject({ applied: true, ready: true, outputs: { publicIp } });
  });

  it("is known to be exact on a cloud only", async () => {
    for (const over of [{}, OWN]) {
      const s = setup([record({ ...over, ready: false })]);
      const follow = vi.fn(s.deps.finisher.follow);
      const setupLink = vi.fn(s.deps.finisher.setupLink);
      Object.assign(s.deps.finisher, { follow, setupLink });
      await s.manager.idle("one");
      await s.manager.renewSetupLink("one");
      const site = { product: DRAFTMESH, domain: DOMAIN, publicIp: "203.0.113.50", exactAddress: over !== OWN };
      expect(follow.mock.calls[0]![0]).toMatchObject(site);
      expect(setupLink.mock.calls[0]![1]).toEqual(site);
    }
  });

  it("does not speak of a cloud account when a change was cut short", async () => {
    const s = setup([record({ ...OWN, applied: false, ready: false })]);
    expect((await s.view()).error!.hint).toMatch(/on your server/);
    expect((await s.view()).error!.hint).not.toMatch(/account/);
  });
});

it("never says SSH to the user", async () => {
  const s = setup([record({ ready: false, sshCidr: "" }), record({ id: "two" })]);
  s.deps.finisher.follow = async () => { throw boom("Could not sign in."); };
  await s.manager.idle("one");
  s.state.plan = [change("digitalocean_firewall", "update")];
  const said = [
    await s.manager.setSsh("one", false), await s.manager.renewSetupLink("one"), await s.manager.setSsh("two", false),
    await s.manager.plan("two"), await s.manager.setSsh("two", true),
  ];
  await s.manager.idle("two");
  said.push(await s.manager.setSsh("two", true));
  expect(JSON.stringify([said, s.views])).not.toMatch(/\bSSH\b/);
});

it("describes an install on the user's own server and resolves its address", async () => {
  const s = setup([record({
    target: "server", server: { host: "a.example.com", port: 22, user: "root" }, ...NOTHING,
  })]);
  s.state.plan = [change("terraform_data")];
  await s.manager.plan("one");
  await s.manager.idle("one");
  expect((await s.view()).review).toMatchObject({ create: [{ label: "Install DraftMesh on a.example.com", count: 1 }], monthlyUsd: null });
  await s.manager.apply("one");
  await s.manager.idle("one");
  expect(s.saved.get("one")).toMatchObject({ outputs: { publicIp: "203.0.113.60" }, hostKey: "SHA256:old", sshCidr: "", ready: true });
});

describe("another product", () => {
  const settled = (over: Partial<DeploymentRecord> = {}) => record({
    product: "tracker", definition: TRACKER, repository: TRACKER_REPOSITORY, settings: input({ answers: { email: "a@example.com" } }), ...over,
  });

  it("can be deployed once it was added, and keeps the settings file it started with", async () => {
    const s = setup();
    expect((await s.manager.create("digitalocean", "tracker")).ok).toBe(false);
    await s.manager.addProduct({ repository: TRACKER_REPOSITORY, branch: "main" });
    expect((await s.manager.products()).map(({ id }) => id)).toEqual(["draftmesh", "deployer", "tracker"]);
    const made = await s.manager.create("digitalocean", "tracker");
    expect(made).toMatchObject({ ok: true, value: { product: "tracker", about: { name: "Example Tracker" }, repository: TRACKER_REPOSITORY } });
    expect([...s.saved.values()][0]).toMatchObject({ definition: TRACKER, settings: { name: "tracker" } });
  });

  it("stays while a server runs it", async () => {
    const s = setup([settled()]);
    s.state.shelved = true;
    expect(problem(await s.manager.removeProduct("tracker"))).toContain("still uses");
    expect(problem(await s.manager.removeProduct("draftmesh"))).toContain("can't be removed");
    expect(s.state.shelved).toBe(true);
  });

  it("needs its secret answers before anything runs, and never shows them", async () => {
    const s = setup([settled({ hasResources: false, applied: false, everApplied: false, ready: false })]);
    s.state.shelved = true;
    await s.manager.connect("one", { target: "digitalocean", token: TOKEN }, false);
    const settings = input({ answers: { email: "a@example.com" } });
    expect(await s.manager.saveSettings("one", settings)).toMatchObject({ ok: false, fields: { "answer.password": expect.any(String) } });
    expect((await s.manager.saveSettings("one", { ...settings, secretAnswers: { password: "a long password" } })).ok).toBe(true);
    // Saved, so it need not be entered again.
    expect((await s.manager.saveSettings("one", settings)).ok).toBe(true);
    const view = await s.view();
    expect(view.answered).toEqual(["password"]);
    expect(JSON.stringify([view, [...s.saved.values()]])).not.toContain("a long password");
  });

  it("asks what a new version asks, before the update", async () => {
    const s = setup([settled()], { releaseCommit: NEWER, validateSettings: (_target, given, product) => answerErrors(product!, given) });
    s.state.shelved = true;
    await s.deps.store.setAnswers("one", { password: "a long password" });
    s.state.tracker = { ...TRACKER, questions: [...TRACKER.questions, { id: "team", env: "TEAM", label: "Your team", type: "text" }] };
    expect((await s.manager.upgrade("one")).ok).toBe(false);
    expect(s.runs).toEqual([]);
    const view = await s.view();
    expect(view.about.questions.map((q) => q.id)).toContain("team");
    // The server still runs the old one.
    expect(s.saved.get("one")).toMatchObject({ releaseCommit: COMMIT, definition: TRACKER });
    expect((await s.manager.saveSettings("one", input({ answers: { email: "a@example.com", team: "Core" } }))).ok).toBe(true);
    await s.manager.plan("one");
    await s.manager.idle("one");
    await s.manager.apply("one");
    await s.manager.idle("one");
    expect(s.saved.get("one")).toMatchObject({ releaseCommit: NEWER, definition: s.state.tracker, settings: { answers: { team: "Core" } } });
  });
});

describe("projects", () => {
  const DOCS = { id: "", name: "Docs" };
  const withProjects = (s: ReturnType<typeof setup>, planned: { name: string; create: boolean } | null, placed: () => Promise<{ id: string; name: string }>) => {
    s.deps.targets.digitalocean.planProject = async ({ record: r }) => (s.log.push(`project ${r.settings.project?.name}`), planned);
    s.deps.targets.digitalocean.placeInProject = async ({ record: r }) => (s.log.push(`place ${r.outputs?.publicIp}`), placed());
  };

  it("shows the move in the review, makes it after the apply, and keeps the project's id", async () => {
    const s = setup([record({ settings: input({ project: DOCS }) })]);
    s.state.plan = [];
    withProjects(s, { name: "Docs", create: true }, async () => ({ id: "p1", name: "Docs" }));
    await s.manager.plan("one");
    await s.manager.idle("one");
    expect(await s.view()).toMatchObject({ stage: "review", review: { create: [], project: { name: "Docs", create: true } } });
    expect(s.log).not.toContain("place 203.0.113.50");
    await s.manager.apply("one");
    await s.manager.idle("one");
    expect(s.log.indexOf("place 203.0.113.50")).toBeGreaterThan(s.log.indexOf("apply"));
    expect(await s.view()).toMatchObject({ stage: "ready", problem: null, settings: { project: { id: "p1", name: "Docs" } } });
  });

  it("has nothing to review when the server is there already, and asks nothing without a project", async () => {
    const s = setup([record({ settings: input({ project: { id: "p1", name: "Docs" } }) }), record({ id: "two" })]);
    s.state.plan = [];
    withProjects(s, null, async () => DOCS);
    for (const id of ["one", "two"]) {
      await s.manager.plan(id);
      await s.manager.idle(id);
      expect((await s.view(id)).stage).toBe("ready");
    }
    expect(s.log.filter((line) => line.startsWith("project"))).toEqual(["project Docs"]);
  });

  it("finishes a server that could not be moved, and says so", async () => {
    const s = setup([record({ settings: input({ project: DOCS }) })]);
    withProjects(s, { name: "Docs", create: false }, async () => { throw new DeployError({ title: "Not allowed.", hint: `Not with ${TOKEN}.` }); });
    await s.manager.plan("one");
    await s.manager.idle("one");
    await s.manager.apply("one");
    await s.manager.idle("one");
    const view = await s.view();
    expect(view).toMatchObject({ stage: "ready", error: null, problem: { title: "The server could not be moved to the project Docs." } });
    expect(JSON.stringify(view)).not.toContain(TOKEN);
  });

  it("refuses a tag that the server's own configuration does not know, until an update", async () => {
    const s = setup([record({ target: "aws" })], { releaseCommit: NEWER });
    s.secrets.set("one", { credentials: { target: "aws", kind: "profile", profile: "work" } });
    s.state.taggable = false;
    expect((await s.view()).canSetProject).toBe(false);
    const refused = await s.manager.saveSettings("one", input({ project: DOCS }));
    expect(!refused.ok && refused.fields).toHaveProperty("project");
    expect((await s.manager.saveSettings("one", input())).ok).toBe(true);
  });
});

describe("email", () => {
  const ses = { kind: "ses" as const, region: "us-east-1", username: "AKIAEXAMPLEEXAMPLE00", from: "docs@example.com" };
  const PASSWORD = "an example password";
  const withPassword = (over: Partial<SettingsInput> = {}) => input({ email: ses, secretAnswers: { emailPassword: PASSWORD }, ...over });

  it("needs the password of the account in the form, and never shows it", async () => {
    const s = setup([record({ hasResources: false, applied: false, everApplied: false, ready: false })]);
    await s.manager.connect("one", { target: "digitalocean", token: TOKEN }, false);
    expect(await s.manager.saveSettings("one", input({ email: ses }))).toMatchObject({ ok: false, fields: { "answer.emailPassword": expect.any(String) } });
    expect((await s.manager.saveSettings("one", withPassword())).ok).toBe(true);
    // Saved, so it need not be entered again, except for another account.
    expect((await s.manager.saveSettings("one", input({ email: { ...ses, from: "wiki@example.com" } }))).ok).toBe(true);
    expect((await s.manager.saveSettings("one", input({ email: { ...ses, region: "eu-west-1" } }))).ok).toBe(false);
    expect(JSON.stringify([await s.view(), [...s.saved.values()]])).not.toContain(PASSWORD);
    expect((await s.manager.saveSettings("one", input())).ok).toBe(true);
    expect((await s.view()).answered).toEqual([]);
    expect((await s.deps.store.secrets("one")).answers).toEqual({});
  });

  it("waits for a version that can send", async () => {
    const s = setup([record()], { releaseCommit: NEWER });
    expect(await s.manager.saveSettings("one", withPassword())).toMatchObject({ ok: false, fields: { email: expect.stringContaining("Update it first") } });
  });

  it("is asked for before an update to a version that requires it", async () => {
    const answers = { email: "a@example.com" };
    const s = setup([record({ product: "tracker", definition: TRACKER, repository: TRACKER_REPOSITORY, settings: input({ answers }) })], {
      releaseCommit: NEWER, validateSettings: (target, given, product) => validateSettings(target, given, product),
    });
    s.state.shelved = true;
    await s.deps.store.setAnswers("one", { password: "a long password" });
    s.state.tracker = { ...TRACKER, email: { required: true, env: { SMTP_HOST: "{host}" } } };
    expect(await s.manager.upgrade("one")).toMatchObject({ ok: false, fields: { email: expect.any(String) } });
    expect(s.runs).toEqual([]);
    // The page offers the choice now, and the server still runs the old version.
    expect((await s.view()).about.email).toEqual({ required: true, purpose: null });
    expect(s.saved.get("one")).toMatchObject({ releaseCommit: COMMIT });
    expect((await s.manager.saveSettings("one", withPassword({ answers, secretAnswers: { emailPassword: "example" } }))).ok).toBe(true);
    expect((await s.manager.plan("one")).ok).toBe(true);
  });

  it("is not kept for a product that sends none", async () => {
    const s = setup([record({ product: "tracker", definition: TRACKER, repository: TRACKER_REPOSITORY, hasResources: false, applied: false, everApplied: false, ready: false })]);
    s.state.shelved = true;
    await s.manager.saveSettings("one", withPassword({ answers: { email: "a@example.com" }, secretAnswers: { password: "a long password", emailPassword: PASSWORD } }));
    expect(s.saved.get("one")?.settings.email).toBeNull();
    expect((await s.view()).answered).toEqual(["password"]);
  });
});

describe("a database and files outside the server", () => {
  const database = { kind: "own" as const, engine: "postgres" as const, host: "db.example.com", port: 5432, name: "library", username: "app", tls: true };
  const storage = { kind: "own" as const, endpoint: "https://s3.example.com", region: "us-east-1", bucket: "uploads", accessKeyId: "AKIAEXAMPLE" };
  const PRODUCT = { ...TRACKER, questions: [], database: LIBRARY.database!, storage: LIBRARY.storage! };
  const library = (over: Partial<DeploymentRecord> = {}) => {
    const s = setup([record({ product: "tracker", definition: PRODUCT, repository: TRACKER_REPOSITORY, ...over })], {
      validateSettings: (target, given, product) => validateSettings(target, given, product),
    });
    s.state.shelved = true;
    s.state.tracker = PRODUCT;
    return s;
  };
  const DRAFT = { hasResources: false, applied: false, everApplied: false, ready: false };

  it("start where the answers about the use suggest, in a new deployment", async () => {
    const s = library();
    const usage = { people: "company", agents: "none", loss: "critical", files: "many", has: "aws" } as const;
    const made = [await s.manager.create("aws", "tracker", undefined, undefined, usage), await s.manager.create("gcp", "tracker", undefined, undefined, usage), await s.manager.create("aws", "tracker")];
    expect(made.map((r) => r.ok && [r.value.usage, r.value.settings.diskGb, r.value.settings.database, r.value.settings.storage])).toEqual([
      [usage, 50, { kind: "managed", size: "" }, { kind: "managed" }], [usage, 50, { kind: "managed", size: "" }, { kind: "managed" }], [null, 20, null, null],
    ]);
  });

  it("need their passwords, which are kept only for the same account and never shown", async () => {
    const s = library(DRAFT);
    expect(await s.manager.saveSettings("one", input({ database, storage }))).toMatchObject({ ok: false, fields: { "answer.databasePassword": expect.any(String), "answer.storageSecret": expect.any(String) } });
    const secretAnswers = { databasePassword: "example-database", storageSecret: "example-storage" };
    expect((await s.manager.saveSettings("one", input({ database, storage, secretAnswers }))).ok).toBe(true);
    expect((await s.manager.saveSettings("one", input({ database: { ...database, name: "other" }, storage }))).ok).toBe(true);
    expect(await s.manager.saveSettings("one", input({ database: { ...database, host: "evil.example.com" }, storage }))).toMatchObject({ ok: false, fields: { "answer.databasePassword": expect.any(String) } });
    expect(JSON.stringify([await s.view(), [...s.saved.values()]])).not.toMatch(/example-(database|storage)/);
    expect((await s.manager.saveSettings("one", input())).ok).toBe(true);
    expect((await s.deps.store.secrets("one")).answers).toEqual({});
  });

  it("only move to the same kind of database, but their details can change", async () => {
    const s = library({ settings: input({ database }) });
    await s.deps.store.setAnswers("one", { databasePassword: "x" });
    expect(await s.view()).toMatchObject({ dataFixed: false, dataMoves: { database, storage: null } });
    expect(await s.manager.saveSettings("one", input({ database: { ...database, engine: "mysql" }, secretAnswers: { databasePassword: "x" } }))).toMatchObject({ ok: false, fields: { database: expect.stringContaining("can't turn that into") } });
    expect((await s.manager.saveSettings("one", input({ database: { ...database, host: "db2.example.com" }, secretAnswers: { databasePassword: "y" } }))).ok).toBe(true);
    expect((await s.manager.plan("one")).ok).toBe(true);
    await vi.waitFor(() => expect(s.runs).not.toEqual([]));
    expect(s.runs[0]!.inUse).toBe(true);
  });

  it("keep the kind and the disk of a data server, and may change its size", async () => {
    const machine = { kind: "machine" as const, engine: "postgres" as const, size: "s-2vcpu-4gb", diskGb: 20 };
    const s = library({ settings: input({ database: machine }) });
    for (const [next, field] of [[{ ...machine, engine: "mysql" as const }, "database"], [{ ...machine, diskGb: 40 }, "databaseDisk"]] as const) {
      expect(await s.manager.saveSettings("one", input({ database: next, secretAnswers: { databasePassword: "x" } }))).toMatchObject({ ok: false, fields: { [field]: expect.any(String) } });
    }
    expect((await s.manager.saveSettings("one", input({ database: { ...machine, size: "s-4vcpu-8gb" } }))).ok).toBe(true);
  });

  it("can move after a first deployment that did not finish", async () => {
    const s = library({ settings: input({ database: { kind: "managed", size: "db-s-1vcpu-1gb" } }), applied: false, everApplied: false, ready: false });
    expect((await s.manager.saveSettings("one", input())).ok).toBe(true);
  });

  it("keep DynamoDB tables, also from an update to a version without them", async () => {
    const s = library({ target: "aws", settings: input({ region: "us-east-1", database: { kind: "dynamodb" } }) });
    expect(await s.manager.saveSettings("one", input({ region: "us-east-1" }))).toMatchObject({ ok: false, fields: { database: expect.stringContaining("DynamoDB") } });
    s.state.tracker = { ...PRODUCT, database: { ...PRODUCT.database, dynamodb: undefined } };
    s.state.source.commit = NEWER;
    await s.deps.store.setCredentials("one", { target: "aws", kind: "profile", profile: "p" }, false);
    expect(await s.manager.upgrade("one")).toMatchObject({ ok: false, fields: { database: expect.stringContaining("DynamoDB") } });
  });

  it("stop an update to a version that can't use them", async () => {
    const s = library({ settings: input({ database: { kind: "managed", size: "db-s-1vcpu-1gb" } }) });
    s.state.tracker = { ...TRACKER, questions: [] };
    s.state.source.commit = NEWER;
    expect(await s.manager.upgrade("one")).toMatchObject({ ok: false, fields: { database: expect.stringContaining("has its data there") } });
    expect(s.runs).toEqual([]);
  });
});

describe("a data server that several products use", () => {
  const PRODUCT = { ...TRACKER, questions: [], database: LIBRARY.database! };
  const KEY = "example-key-of-the-data-server";
  const passwordOf = (slot: number) => createHash("sha256").update(`${KEY}:${slot}`).digest("hex");
  const machine = { kind: "machine" as const, engine: "postgres" as const, size: "s-2vcpu-4gb", diskGb: 20 };
  const shared = { kind: "shared" as const, engine: "postgres" as const, from: "one" };
  const address = { host: "10.1.1.1", port: 5432, network: { vpc: "v-1", tag: "git-database" } };
  const DRAFT = { hasResources: false, applied: false, everApplied: false, ready: false, outputs: null };
  const about = { product: "tracker", definition: PRODUCT, repository: TRACKER_REPOSITORY };
  const git = (over: Partial<DeploymentRecord> = {}) => record({ ...about, id: "one", settings: input({ domain: "git.example.com", database: machine }), share: { ...address, used: [] }, ...over });
  const wiki = (id = "two", over: Partial<DeploymentRecord> = {}) => record({ ...about, id, settings: input({ domain: `${id}.example.com` }), ...DRAFT, ...over });
  const start = (...records: DeploymentRecord[]) => {
    const s = setup(records, { validateSettings: (target, given, product) => validateSettings(target, given, product) });
    s.state.shelved = true;
    s.state.tracker = PRODUCT;
    Object.assign(s.state.outputs, { shared_data: JSON.stringify({ host: address.host, port: address.port, ...address.network }), data_shares_key: KEY });
    return s;
  };
  const choose = (s: ReturnType<typeof start>, id = "two", over: Partial<SettingsInput> = {}) => s.manager.saveSettings(id, input({ domain: `${id}.example.com`, database: shared, ...over }));
  const planned = async (s: ReturnType<typeof start>, id = "two") => {
    expect((await s.manager.plan(id)).ok).toBe(true);
    await s.manager.idle(id);
  };
  const viewOf = async (s: ReturnType<typeof start>, id: string) => (await s.manager.list()).find((v) => v.id === id)!;

  it("is offered once it is there, and only when it was made for that", async () => {
    const s = start(git({ ...DRAFT, share: null }), wiki());
    expect((await viewOf(s, "two")).dataServers).toEqual([]);
    await deploy(s, "one");
    expect(s.saved.get("one")!.share).toEqual({ ...address, used: [] });
    expect((await viewOf(s, "two")).dataServers).toEqual([{ id: "one", name: "git.example.com", engine: "postgres", region: "nyc3" }]);

    const old = start(git({ share: null }), wiki());
    await deploy(old, "one");
    expect(old.saved.get("one")!.share).toBeNull();
    expect((await viewOf(old, "two")).dataServers).toEqual([]);
  });

  it("gives each product a database and a password of its own, and never shows the password", async () => {
    const s = start(git(), wiki(), wiki("three"));
    for (const id of ["two", "three"]) {
      expect((await choose(s, id)).ok).toBe(true);
      await planned(s, id);
    }
    expect(s.saved.get("one")!.share!.used).toEqual([{ slot: 1, id: "two", name: "two.example.com", gone: false }, { slot: 2, id: "three", name: "three.example.com", gone: false }]);
    expect((await s.deps.store.secrets("two")).answers).toEqual({ databasePassword: passwordOf(1) });
    expect((await s.deps.store.secrets("three")).answers).toEqual({ databasePassword: passwordOf(2) });
    await s.manager.apply("two");
    await s.manager.idle("two");
    expect(s.saved.get("two")!.sharedData).toEqual({ ...address, from: "one", name: "git.example.com", slot: 1 });
    expect(await viewOf(s, "two")).toMatchObject({ dataServer: "git.example.com" });
    // Only a plan so far, so nothing of the third is there.
    expect((await viewOf(s, "one")).sharesData).toEqual([{ name: "two.example.com", here: true }]);
    expect(JSON.stringify([await s.manager.list(), [...s.saved.values()]])).not.toMatch(new RegExp(`${KEY}|${passwordOf(1)}|${passwordOf(2)}`));
    // Saving the form again keeps the password.
    expect((await choose(s, "two", { size: "s-4vcpu-8gb" })).ok).toBe(true);
    await planned(s);
    expect(s.runs.at(-1)!.redact).toContain(passwordOf(1));
  });

  it.each<[string, Partial<DeploymentRecord>, Partial<SettingsInput>, string]>([
    ["another region", {}, { region: "ams3" }, "another region"],
    ["another account", { accountId: "id-other" }, {}, "another account"],
    ["another kind of database", {}, { database: { ...shared, engine: "mysql" } }, "can't be used"],
    ["a server that is being deleted", { removing: true }, {}, "can't be used"],
    ["a server that moved to another Deployer", { move: { state: "done", to: "https://deployer.example.com", id: "m", talk: "t" } as DeploymentRecord["move"] }, {}, "can't be used"],
    ["one without room", { share: { ...address, used: Array.from({ length: 15 }, (_, i) => ({ slot: i + 1, id: `x${i}`, name: "x", gone: i > 3 })) } }, {}, "can't be used"],
  ])("refuses %s", async (_case, over, settings, message) => {
    expect(await choose(start(git(over), wiki()), "two", settings)).toMatchObject({ ok: false, fields: { database: expect.stringContaining(message) } });
  });

  it("can't be deleted while a product uses it, and never gives a used database to another one", async () => {
    const s = start(git(), wiki(), wiki("three"));
    await choose(s);
    await deploy(s, "two");
    expect(problem(await s.manager.destroy("one", "git.example.com"))).toContain("two.example.com");
    expect(s.saved.get("one")!.removing).toBe(false);
    await s.manager.destroy("two", "two.example.com");
    await s.manager.idle("two");
    expect(s.saved.has("two")).toBe(false);
    expect(s.saved.get("one")!.share!.used).toEqual([{ slot: 1, id: "two", name: "two.example.com", gone: true }]);
    await choose(s, "three");
    await planned(s, "three");
    expect(s.saved.get("one")!.share!.used.at(-1)).toMatchObject({ slot: 2, id: "three" });
    // A plan alone put nothing into it.
    await s.manager.forget("three", false);
    expect(s.saved.get("one")!.share!.used).toHaveLength(1);
    expect((await s.manager.destroy("one", "git.example.com")).ok).toBe(true);
  });

  it("is checked once more before the first deployment", async () => {
    const s = start(git(), wiki());
    await choose(s);
    await planned(s);
    await s.manager.destroy("one", "git.example.com");
    await s.manager.idle("one");
    await s.manager.apply("two");
    await s.manager.idle("two");
    expect((await viewOf(s, "two")).error?.title).toContain("was deleted");
    expect(s.saved.get("two")!.hasResources).toBe(false);
  });

  it("goes on working for a product whose Deployer does not have it", async () => {
    const sharedData = { ...address, from: "one", name: "git.example.com", slot: 1 };
    const s = start(wiki("two", { hasResources: true, applied: true, everApplied: true, ready: true, sharedData, settings: input({ domain: "two.example.com", database: shared }) }));
    await s.manager.plan("two");
    await s.manager.idle("two");
    expect((await viewOf(s, "two")).error?.title).toContain("not on this computer");
    await s.deps.store.setAnswers("two", { databasePassword: passwordOf(1) });
    await planned(s);
    expect(await viewOf(s, "two")).toMatchObject({ stage: "review", dataServer: "git.example.com" });

    const other = start(git({ share: { ...address, used: [{ slot: 1, id: "two", name: "two.example.com", gone: false }] } }));
    expect((await viewOf(other, "one")).sharesData).toEqual([{ name: "two.example.com", here: false }]);
  });

  it("can be left for another one, which then has the data", async () => {
    const s = start(git(), git({ id: "other", settings: input({ domain: "other.example.com", database: machine }) }), wiki());
    await choose(s);
    await deploy(s, "two");
    expect((await choose(s, "two", { database: { ...shared, from: "other" } })).ok).toBe(true);
    await planned(s);
    // Only looked at so far, so dropping it gives up the new place and keeps the old one.
    await s.manager.discardPlan("two");
    const used = (id: string) => s.saved.get(id)!.share!.used.map((u) => [u.id, u.gone]);
    expect([used("one"), used("other")]).toEqual([[["two", false]], []]);
    await choose(s, "two", { database: { ...shared, from: "other" } });
    await deploy(s, "two");
    expect(s.log).toContain("copy data and stay stopped");
    expect([used("one"), used("other")]).toEqual([[["two", true]], [["two", false]]]);
    expect(s.saved.get("two")).toMatchObject({ ready: true, restore: null, sharedData: { from: "other", slot: 1 } });
  });
});

describe("saving the documentation to DraftMesh", () => {
  const png = "iVBORw0KGgoAAAA";
  it("writes the document itself, and takes only pictures of it", async () => {
    const save = vi.fn(async () => ({ workspace: "Our deployments", replaced: 0, kept: [] }));
    const s = setup([record()]);
    s.deps.draftmesh.save = save;
    const written = await s.manager.documentation();
    if (!written.ok) throw new Error("not written");
    const pictures = written.value.pictures.map(({ name }) => ({ name, png }));
    expect(await s.manager.saveToDraftmesh(pictures.slice(1))).toMatchObject({ ok: false, error: { title: "Your deployments have changed meanwhile." } });
    await expect(s.manager.saveToDraftmesh(pictures.map(({ name }) => ({ name, png: "PHN2Zz4" })))).rejects.toThrow("Invalid picture");
    expect(save).not.toHaveBeenCalled();
    expect((await s.manager.saveToDraftmesh(pictures, { create: "D" })).ok).toBe(true);
    expect(save).toHaveBeenCalledWith(written.value, pictures, { create: "D" });
  });

  it("explains what went wrong there", async () => {
    const s = setup([record()]);
    s.deps.draftmesh.workspaces = async () => { throw boom("This DraftMesh did not answer."); };
    expect(problem(await s.manager.draftmeshWorkspaces())).toBe("This DraftMesh did not answer. Try again.");
  });
});
