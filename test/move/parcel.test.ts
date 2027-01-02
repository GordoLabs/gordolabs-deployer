import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
// @ts-expect-error A plain script, without types.
import { currentFiles } from "../../scripts/known-templates.mjs";
import KNOWN from "../../src/move/known-templates.json";
import { readParcel, type Parcel } from "../../src/move/parcel";
import { TARGET_IDS } from "../../src/shared/contract";
import { DeployError } from "../../src/shared/internal";
import { input, record, TRACKER } from "../main/fakes";
import { deployed, PROVIDER, realStore, state } from "./helpers";

let dir: string;
let parcel: Parcel;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "dm-parcel-"));
  const store = await deployed(dir, record());
  parcel = { format: 1, record: record(), files: await store.pack("one"), secrets: { oidcClientSecret: "s", answers: { emailPassword: "p" } } };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** The parcel after a change to its JSON. */
function changed(change: (p: any) => void): string {
  const copy = JSON.parse(JSON.stringify(parcel));
  change(copy);
  return JSON.stringify(copy);
}
const refused = (json: string): string => {
  try {
    readParcel(json);
  } catch (error) {
    expect(error).toBeInstanceOf(DeployError);
    return (error as DeployError).user.title;
  }
  throw new Error("It was accepted");
};

it("knows every template that this version ships", () => {
  // After a change under terraform/ or locks/: node scripts/known-templates.mjs
  for (const [place, sum] of currentFiles() as [string, string][]) expect((KNOWN as Record<string, string[]>)[place], place).toContain(sum);
});

it("takes over what a store packs, and nothing that Terraform left there", () => {
  const read = readParcel(JSON.stringify(parcel));
  expect(read).toEqual(parcel);
  expect(Object.keys(read.files.templates)).toEqual(expect.arrayContaining(["digitalocean/main.tf", "digitalocean/.terraform.lock.hcl", "modules/bootstrap/files/bootstrap.sh"]));
  expect(Object.keys(read.files.templates).filter((path) => path.includes(".terraform/") || path.startsWith("aws/"))).toEqual([]);
});

it("keeps a source of its own, and takes an app that does not know of one", () => {
  expect(readParcel(changed((p) => { p.record.ownSource = true; })).record.ownSource).toBe(true);
  expect(readParcel(changed((p) => { delete p.record.ownSource; })).record.ownSource).toBe(false);
  refused(changed((p) => { p.record.ownSource = "yes"; }));
});

it("takes the password of a database at AWS, which Terraform keeps itself, and the settings of both", async () => {
  const database = { kind: "managed" as const, size: "db.t4g.small" };
  const own = record({ target: "aws", settings: input({ database, storage: { kind: "managed" } }) });
  const { templates } = await (await deployed(join(dir, "aws-data"), own)).pack("one");
  const both = JSON.stringify({ version: 4, resources: ['provider["registry.terraform.io/hashicorp/aws"]', 'provider["terraform.io/builtin/terraform"]'].map((provider) => ({ provider })) });
  const read = readParcel(JSON.stringify({ ...parcel, record: own, files: { ...parcel.files, templates, state: both } }));
  expect(read.record.settings).toMatchObject({ database, storage: { kind: "managed" } });
  refused(changed((p) => { p.files.state = both; }));
});

it("takes settings from a Deployer that knows no database", () => {
  expect(readParcel(changed((p) => { delete p.record.settings.database; delete p.record.settings.storage; })).record.settings).toMatchObject({ database: null, storage: null });
});

it.each(TARGET_IDS)("packs a configuration for %s that is known", async (target) => {
  const own = record({ target, ...(target === "server" ? { server: { host: "203.0.113.50", port: 22, user: "root" } } : {}) });
  const store = await deployed(join(dir, target), own);
  const { templates } = await store.pack("one");
  const provider = { digitalocean: PROVIDER, aws: 'provider["registry.terraform.io/hashicorp/aws"]', azure: 'provider["registry.terraform.io/hashicorp/azurerm"]', gcp: 'provider["registry.terraform.io/hashicorp/google"]', server: 'provider["terraform.io/builtin/terraform"]' }[target];
  expect(readParcel(JSON.stringify({ ...parcel, record: own, files: { ...parcel.files, templates, state: state(provider) } })).record.target).toBe(target);
});

const ADDRESS = { host: "10.1.1.1", port: 5432, network: { tag: "git-database" } };
const SHARE = { ...ADDRESS, used: [{ slot: 1, id: "two", name: "wiki.example.com", gone: false }] };
const JOINED = { ...ADDRESS, from: "data", name: "git.example.com", slot: 2 };

describe("refuses", () => {
  it("a configuration that this project never published", () => {
    const evil = 'resource "null_resource" "x" { provisioner "local-exec" { command = "id" } }';
    const title = "This server was set up with a version that the web Deployer does not know.";
    expect(refused(changed((p) => { p.files.templates["digitalocean/main.tf"] += "\n"; }))).toBe(title);
    expect(refused(changed((p) => { p.files.templates["digitalocean/evil.tf"] = evil; }))).toBe(title);
    expect(refused(changed((p) => { p.files.templates["digitalocean/../../../x.tf"] = p.files.templates["digitalocean/main.tf"]; }))).toBe(title);
    expect(refused(changed((p) => { p.files.templates["constructor"] = "x"; }))).toBe(title);
    // A file that is fine at another place.
    expect(refused(changed((p) => { p.files.templates["digitalocean/outputs.tf"] = p.files.templates["digitalocean/main.tf"]; }))).toBe(title);
    refused(changed((p) => { delete p.files.templates["digitalocean/.terraform.lock.hcl"]; }));
  });

  it("a state that names other providers", () => {
    for (const provider of ['provider["registry.terraform.io/evil/evil"]', 'provider["evil.example.com/digitalocean/digitalocean"]', `module.x.${PROVIDER}`, undefined]) {
      refused(changed((p) => { p.files.state = JSON.stringify({ version: 4, resources: [{ provider }] }); }));
    }
    refused(changed((p) => { p.files.state = "{}"; }));
    refused(changed((p) => { p.files.state = "not json"; }));
  });

  it("values that a script, an address or a path could trip over", () => {
    const changes: ((r: any) => void)[] = [
      (r) => { r.id = "../one"; }, (r) => { r.id = "One"; }, (r) => { r.version = 2; }, (r) => { r.target = "azure"; }, (r) => { r.product = "tracker"; },
      (r) => { r.repository = "https://github.com/a/b;id"; }, (r) => { r.repository = "http://github.com/a/b"; }, (r) => { r.branch = "-x"; }, (r) => { r.releaseCommit = "main"; },
      (r) => { r.settings.domain = 5; }, (r) => { r.settings.surprise = 1; }, (r) => { r.outputs.publicIp = "$(id)"; }, (r) => { r.outputs = null; }, (r) => { r.sshCidr = "all"; }, (r) => { r.webLimit = ["x"]; },
      (r) => { r.hostKey = "x"; }, (r) => { r.server = { host: "a", port: 22, user: "root" }; }, (r) => { r.applied = false; }, (r) => { r.removing = true; }, (r) => { r.bootKey = "ssh-rsa x"; },
      (r) => { r.dnsRecords = [{ provider: "evil" }]; },
      (r) => { r.share = { ...SHARE, host: "$(id)" }; }, (r) => { r.share = { ...SHARE, network: { tag: "a b" } }; }, (r) => { r.share = { ...SHARE, used: [{ slot: 16, id: "two", name: "x", gone: false }] }; },
      (r) => { r.sharedData = { ...JOINED, slot: "1;id" }; }, (r) => { r.settings.database = { kind: "shared", engine: "postgres", from: "one" }; }, (r) => { r.sharedData = JOINED; },
    ];
    for (const change of changes) refused(changed((p) => change(p.record)));
    refused(changed((p) => { p.files.privateKey = "x"; }));
    refused(changed((p) => { p.secrets.answers = { __proto__x: "a" }; }));
    refused(changed((p) => { p.format = 2; }));
    refused("[]");
    refused("{");
  });

  it("a bad definition of an added product, and takes a good one", () => {
    const own = (definition: unknown) => changed((p) => { Object.assign(p.record, { product: "tracker", definition }); });
    expect(readParcel(own(TRACKER)).record.definition).toEqual(TRACKER);
    refused(own({ ...TRACKER, health: "$(id)" }));
    refused(own(null));
  });
});

it("keeps what it knows about a data server that several products use", () => {
  const settings = { kind: "shared", engine: "postgres", from: "data" };
  const read = (change: (r: any) => void) => readParcel(changed((p) => change(p.record))).record;
  expect(read((r) => { r.share = SHARE; }).share).toEqual(SHARE);
  expect(read((r) => { r.settings.database = settings; r.sharedData = JOINED; }).sharedData).toEqual(JOINED);
  // From before there were any.
  expect(read((r) => { delete r.share; delete r.sharedData; })).toMatchObject({ share: null, sharedData: null });
});

it("never brings along a move of its own, or keys that were left in by mistake", () => {
  const read = readParcel(changed((p) => {
    p.record.move = { state: "done" };
    p.record.takeover = { id: "x" };
    p.secrets.credentials = { target: "digitalocean", token: "t" };
  }));
  expect(read.record).toMatchObject({ move: null, takeover: null });
  expect(read.secrets).toEqual(parcel.secrets);
});

it("unpacks everything encrypted on a server, or nothing", async () => {
  const store = realStore(join(dir, "server"), true);
  await store.unpack(parcel.record, parcel.files);
  const folder = store.folder("one");
  expect(readdirSync(join(folder, "state"))).toEqual(["terraform.tfstate.sealed"]);
  expect(readdirSync(join(folder, "ssh"))).toEqual(["id_ed25519.sealed"]);
  expect(readFileSync(join(folder, "ssh/id_ed25519.sealed")).includes("OPENSSH")).toBe(false);
  expect(await store.pack("one")).toEqual(parcel.files);
  await expect(store.unpack(parcel.record, parcel.files)).rejects.toThrow();
  await expect(store.unpack({ ...parcel.record, id: "two" }, { ...parcel.files, templates: { "../../x": "" } })).rejects.toThrow();
  expect(readdirSync(join(dir, "server/deployments"))).toEqual(["one"]);
});

it("the app's folder keeps only its record after a move, also when it is read again", async () => {
  const store = realStore(dir, false);
  await store.strip("one");
  await store.save(record({ move: { state: "done", to: "https://deploy.example.com", id: "x", talk: "" } }));
  await store.list();
  expect(readdirSync(store.folder("one"))).toEqual(["record.json"]);
});
