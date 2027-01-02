// The adapters and terraform/ must agree: Terraform refuses nothing louder than a warning for a
// variable it does not know, so a rename there would silently drop a setting here.
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TARGET_IDS, type SettingsInput, type TargetId } from "../../src/shared/contract";
import type { StoredCredentials } from "../../src/shared/internal";
import { RELEASE_REPOSITORY } from "../../src/shared/release";
import { createTargets, extraEnv } from "../../src/targets/index";
import { LIBRARY } from "../../src/renderer/fake-api";
import { ENGINES, databaseValues, storageValues } from "../../src/shared/data-services";
import { COMMIT, context, fakeFetch, settings } from "./helpers";

const terraform = (target: TargetId | "modules/data-server", file: string) =>
  readFileSync(fileURLToPath(new URL(`../../terraform/${target}/${file}`, import.meta.url)), "utf8");

const credentials: Record<TargetId, StoredCredentials> = {
  digitalocean: { target: "digitalocean", token: "t" },
  aws: { target: "aws", kind: "profile", profile: "p" },
  azure: { target: "azure", tenantId: `${"1".repeat(8)}-1111-1111-1111-${"1".repeat(12)}`, clientId: "c", clientSecret: "s", subscriptionId: `${"2".repeat(8)}-2222-2222-2222-${"2".repeat(12)}` },
  gcp: {
    target: "gcp",
    serviceAccountJson: JSON.stringify({
      type: "service_account", project_id: "my-project-id", client_email: "d@example.com",
      private_key: generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }),
    }),
  },
  server: { target: "server" },
};

const targets = createTargets({ fetchFn: fakeFetch({}) });
const varsOf = (target: TargetId, over: Partial<SettingsInput> = {}, sshCidr = "", prepared = {}) =>
  targets[target].vars(context(target, credentials[target], { settings: settings(over), sshCidr }), prepared);

describe.each(TARGET_IDS)("%s", (target) => {
  const source = terraform(target, "variables.tf");
  // A variable block closes with "}" at the start of a line.
  const declared = new Map(Array.from(source.matchAll(/^variable "([^"]+)" \{\n([\s\S]*?)^\}/gm), (m) => [m[1]!, m[2]!]));
  const required = [...declared].filter(([, body]) => !/^\s*default\s*=/m.test(body)).map(([name]) => name);

  it("sets only declared variables, and every required one", () => {
    for (const over of [{}, { dnsZone: "dns/example.com" }, { project: { id: "", name: "Docs" } }, { image: { kind: "custom", image: "registry.example.com/d:1" } as const }]) {
      const names = Object.keys(varsOf(target, over, "203.0.113.7/32"));
      expect([...declared.keys()]).toEqual(expect.arrayContaining(names));
      expect(names).toEqual(expect.arrayContaining(required));
    }
    expect([...declared.keys()]).toContain("extra_env");
  });

  it("builds the pinned commit, or runs the named image", () => {
    expect(varsOf(target)).toMatchObject({ build_from_git: `${RELEASE_REPOSITORY}.git#${COMMIT}` });
    expect(varsOf(target)).not.toHaveProperty("build_target");
    const custom = varsOf(target, { image: { kind: "custom", image: "registry.example.com/d:1" } });
    expect(custom).toMatchObject({ image: "registry.example.com/d:1" });
    expect(custom).not.toHaveProperty("build_from_git");
  });

  it("builds the Deployer from its own stage, in the repository of the record", () => {
    const over = { product: "deployer", repository: "https://github.example.com/team/draftmesh" } as const;
    const vars = targets[target].vars(context(target, credentials[target], over), {});
    expect(vars).toMatchObject({ build_from_git: `https://github.example.com/team/draftmesh.git#${COMMIT}`, build_target: "deployer", build_branch: "main" });
    expect([...declared.keys()]).toEqual(expect.arrayContaining(Object.keys(vars)));
    // Passed in the environment, where a name Terraform does not know is not even a warning.
    expect(declared.get("git_token")).toMatch(/^\s*sensitive\s*= true$/m);
    expect(terraform(target, "main.tf")).toMatch(/^\s*git_token\s*= var\.git_token$/m);
    expect(terraform(target, "main.tf")).toMatch(/^\s*build_target\s*= var\.build_target$/m);
    expect(terraform(target, "main.tf")).toMatch(/^\s*build_branch\s*= var\.build_branch$/m);
    expect(varsOf(target)).not.toHaveProperty("build_branch");
  });

  const data = (over: Partial<SettingsInput>) => targets[target].vars(context(target, credentials[target], { product: LIBRARY.id, definition: LIBRARY, settings: settings(over) }), {});

  it("says nothing of data services until somebody chooses one, because an older configuration does not know them", () => {
    const vars = data({});
    expect(vars).not.toHaveProperty("database");
    expect(vars).not.toHaveProperty("storage");
    expect(vars.product).not.toHaveProperty("overlay");
    expect(data({ storage: { kind: "managed" } }).product).not.toHaveProperty("overlay");
  });

  it("uses the second compose file with any database that is not the product's own", () => {
    const own = { kind: "own", engine: "mysql", host: "db.example.com", port: ENGINES.mysql.port, name: "a", username: "b", tls: true } as const;
    expect(data({ database: own }).product).toMatchObject({ compose: "compose.yaml", overlay: "compose.database.yaml" });
    expect(data({ database: own })).not.toHaveProperty("database");
    expect(declared.get("product")).toContain("overlay = optional(string");
  });

  it("gives what Terraform makes the same values as what the user has", () => {
    const main = terraform(target, "main.tf");
    const own = { database: databaseValues({ kind: "own", engine: "postgres", host: "h", port: 1, name: "n", username: "u", tls: true }, "p"), storage: storageValues({ kind: "own", endpoint: "e", region: "r", bucket: "b", accessKeyId: "a" }, "s") };
    const tables = { endpoint: "", region: "", prefix: "", accessKeyId: "", secretAccessKey: "" };
    const made = Array.from(main.matchAll(/^ +values = \{\n([\s\S]*?)^ +\}\n/gm), ([, body]) => Array.from(body!.matchAll(/^\s*(\w+)\s*=/gm), ([, name]) => name!).sort());
    const expected = [...(declared.has("database") ? [own.database] : []), ...(declared.has("storage") ? [own.storage] : []), ...(declared.has("dynamodb") ? [tables] : [])];
    expect(made).toEqual(expected.map((values) => Object.keys(values).sort()));
    if (declared.has("database")) expect(data({ database: { kind: "managed", size: "s" } }).database).toEqual({ version: "17", size: "s", env: LIBRARY.database!.env });
    if (declared.has("storage")) expect(data({ storage: { kind: "managed" } }).storage).toEqual({ env: LIBRARY.storage!.env });
  });

  it.skipIf(target === "server")("asks for a data server through a declared variable, with the same values for the product", () => {
    const vars = data({ database: { kind: "machine", engine: "mysql", size: "s", diskGb: 30 } });
    expect(vars.data_server).toEqual({ engine: "mysql", size: "s", disk_gb: 30, env: LIBRARY.database!.env });
    expect(vars.product).toMatchObject({ overlay: "compose.database.yaml" });
    expect(Array.from(declared.get("data_server")!.matchAll(/^ {4}(\w+) +=/gm), ([, name]) => name)).toEqual(Object.keys(vars.data_server as object));
    const values = /values"[\s\S]*?value = \{\n([\s\S]*?)\n {2}\}/.exec(terraform("modules/data-server", "outputs.tf"))![1]!;
    expect(Array.from(values.matchAll(/^ +(\w+) +=/gm), ([, name]) => name).sort())
      .toEqual(Object.keys(databaseValues({ kind: "own", engine: "mysql", host: "h", port: 1, name: "n", username: "u", tls: true }, "p")).sort());
    // The disk with the database on it is one that a plan may not delete.
    expect(readFileSync(fileURLToPath(new URL("../../src/engine/terraform.ts", import.meta.url)), "utf8")).toContain(`"${/resource "(\w+(?:volume|disk))" "data_server"/.exec(terraform(target, "main.tf"))![1]}.data_server[0]"`);
  });

  it.runIf(target === "aws")("asks for DynamoDB tables through a declared variable", () => {
    const vars = data({ database: { kind: "dynamodb" } });
    expect(vars.dynamodb).toEqual(LIBRARY.database!.dynamodb);
    expect(vars.product).toMatchObject({ overlay: "compose.database.yaml" });
    for (const name of ["name", "key", "sort", "expires", "indexes"]) expect(declared.get("dynamodb")).toMatch(new RegExp(`^ +${name} +=`, "m"));
  });

  it.skipIf(target === "server")("joins the data server of another product with what that one's outputs say", () => {
    const networks: Record<TargetId, Record<string, string>> = { aws: { vpc: "v", subnet: "s", zone: "z", group: "g" }, digitalocean: { vpc: "v", tag: "t" }, azure: { subnet: "s", group: "g" }, gcp: { tag: "t" }, server: {} };
    const network = networks[target];
    const vars = context(target, credentials[target], { product: "library", definition: LIBRARY, sharedData: { from: "one", name: "git.example.com", slot: 3, host: "10.1.1.1", port: 5432, network }, settings: settings({ database: { kind: "shared", engine: "postgres", from: "one" } }) });
    const given = targets[target].vars(vars, {}).shared_data as object;
    expect(given).toEqual({ host: "10.1.1.1", port: 5432, ...network });
    const names = (text: string): string[] => Array.from(text.matchAll(/^ {4}(\w+) +=/gm), ([, name]) => name!).sort();
    expect(names(declared.get("shared_data")!)).toEqual(Object.keys(given).sort());
    expect(names(/output "shared_data"([\s\S]*?)\n\}/.exec(terraform(target, "outputs.tf"))![1]!)).toEqual(Object.keys(given).sort());
    expect(extraEnv(vars.record, undefined, { databasePassword: "p" })).toMatchObject({ DATABASE_URL: expect.stringContaining("postgres://share3:p@10.1.1.1:5432/share3") });
  });

  it("names every kind of resource it creates", () => {
    const types = Array.from(terraform(target, "main.tf").matchAll(/^resource "([^"]+)"/gm), (m) => m[1]!);
    expect(types.length).toBeGreaterThan(0);
    expect(Object.keys(targets[target].resourceLabels).sort()).toEqual([...new Set(types)].sort());
  });

  it.skipIf(target === "server")("opening SSH changes the allowed addresses and nothing else", () => {
    const closed = varsOf(target);
    expect(closed.ssh_allowed_cidrs).toEqual([]);
    expect(varsOf(target, {}, "203.0.113.7/32")).toEqual({ ...closed, ssh_allowed_cidrs: ["203.0.113.7/32"] });
  });

  it.skipIf(target === "server")("limits the site through a declared variable, and says nothing while everyone may connect", () => {
    expect(varsOf(target)).not.toHaveProperty("web_allowed_cidrs");
    const limited = (over: object) => targets[target].vars(context(target, credentials[target], { settings: settings(), webLimit: ["104.16.0.0/13"], ...over }), {});
    expect(limited({})).toEqual({ ...varsOf(target), web_allowed_cidrs: ["104.16.0.0/13"] });
    // The app checks the server at its own address, also when it may not sign in.
    expect(limited({ sshCidr: "203.0.113.7/32" }).web_allowed_cidrs).toEqual(["104.16.0.0/13", "203.0.113.7/32"]);
    expect(limited({ webSelf: "203.0.113.8/32" }).web_allowed_cidrs).toEqual(["104.16.0.0/13", "203.0.113.8/32"]);

    expect(declared.get("web_allowed_cidrs")).toMatch(/default\s*= \["0\.0\.0\.0\/0"/);
    const main = terraform(target, "main.tf");
    expect(main.match(/[=:] var\.web_allowed_cidrs$/gm)!.length).toBeGreaterThan(0);
    // What is open to everyone still: the way out, and HTTP/3 only while the site is.
    expect(main).toMatch(/web_open = contains\(var\.web_allowed_cidrs, "0\.0\.0\.0\/0"\)/);
  });

  it("signs in to the right place, and refuses while there is none", () => {
    const { ssh } = targets[target];
    const ctx = context(target, credentials[target], { outputs: { publicIp: "203.0.113.5", url: "https://docs.example.com" } });
    const user = { digitalocean: "root", aws: "ubuntu", azure: "deployer", gcp: "draftmesh", server: "admin" }[target];
    expect(ssh(ctx.record)).toEqual(target === "server" ? { host: "203.0.113.9", port: 2222, user } : { host: "203.0.113.5", port: 22, user });
    expect(() => ssh({ ...ctx.record, outputs: null, server: null })).toThrow();
  });
});

it("gcp: refuses SSH from everywhere but the allowed address, whatever the network's own rules say", () => {
  const block = (file: string, head: string): string => {
    const text = terraform("gcp", file);
    const start = text.indexOf(`${head} {\n`);
    expect(start).toBeGreaterThanOrEqual(0);
    return text.slice(start, text.indexOf("\n}", start));
  };
  for (const cidr of ["", "203.0.113.7/32"]) expect(varsOf("gcp", {}, cidr).close_other_ssh).toBe(true);
  // Off by default: someone who runs the configuration by hand may rely on the network's rules.
  expect(block("variables.tf", 'variable "close_other_ssh"')).toMatch(/^\s*default\s*=\s*false$/m);

  const deny = block("main.tf", 'resource "google_compute_firewall" "deny_ssh"');
  expect(deny).toMatch(/count = var\.close_other_ssh \? 1 : 0/);
  expect(deny).toMatch(/deny \{\s*protocol = "tcp"\s*ports\s*= \["22"\]/);
  expect(deny).toContain('source_ranges = ["0.0.0.0/0"]');
  expect(deny).toContain("target_tags   = [var.name]");
  const denied = Number(/priority\s*= (\d+)/.exec(deny)![1]);
  const allow = /priority\s*= var\.close_other_ssh \? (\d+) : (\d+)/.exec(block("main.tf", 'resource "google_compute_firewall" "ssh"'))!;
  // The lower number wins; 65534 is default-allow-ssh, and 1000 is what a rule without a priority gets.
  expect(Number(allow[1])).toBeLessThan(denied);
  expect(denied).toBeLessThan(65534);
  expect(allow[2]).toBe("1000");
});

it("gcp: refuses everyone else at the web ports while the site is limited", () => {
  const main = terraform("gcp", "main.tf");
  const deny = main.slice(main.indexOf('"deny_web" {'), main.indexOf("\n}", main.indexOf('"deny_web" {')));
  expect(deny).toMatch(/count = local\.web_open \? 0 : 1/);
  expect(deny).toMatch(/priority\s*= 1000/);
  expect(deny).toMatch(/protocol = "tcp"\s*ports\s*= \["80", "443"\]/);
  expect(deny).toMatch(/protocol = "udp"\s*ports\s*= \["443"\]/);
  // The same with and without the limit: Google changes the two rules in no fixed order, and a deny wins a tie.
  expect(main.slice(main.indexOf('"web" {'), main.indexOf('"deny_web" {'))).toMatch(/^  priority = 900$/m);
});

it("aws: keeps the text whose change would replace the firewall of a running server", () => {
  expect(terraform("aws", "main.tf")).toContain('description = "${local.what}: HTTP and HTTPS from anywhere, SSH from the allowed ranges"');
  expect(terraform("aws", "main.tf")).toContain('what = var.product == null ? "DraftMesh" : var.product.id');
});

it("aws: tags with the project only when there is one, so that an older configuration never sees the variable", () => {
  expect(varsOf("aws")).not.toHaveProperty("project");
  expect(varsOf("aws", { project: { id: "", name: "Docs" } })).toMatchObject({ project: "Docs" });
  expect(terraform("aws", "versions.tf")).toContain('var.project == "" ? {} : { Project = var.project }');
});

it("a new size can be applied to a running server", () => {
  expect(terraform("gcp", "main.tf")).toMatch(/^\s*allow_stopping_for_update = true$/m);
  expect(terraform("digitalocean", "main.tf")).toMatch(/^\s*resize_disk = false$/m);
});

it("says nothing about SSH in the names of things", () => {
  for (const target of TARGET_IDS) expect(Object.values(targets[target].resourceLabels).join()).not.toMatch(/ssh/i);
});

it("server: takes the connection from the record and asks no provider anything", async () => {
  const { server } = targets;
  const ctx = context("server", { target: "server" });
  expect(await server.prepare(ctx)).toEqual({});
  expect(server.vars(ctx, {})).toMatchObject({ host: "203.0.113.9", ssh_port: 2222, ssh_user: "admin", ssh_private_key_path: "/tmp/deployment/id_ed25519" });
  expect(server.env({ target: "server" })).toEqual({});
  expect(await server.verify({ target: "server" })).toEqual({ accountId: "server", accountLabel: "Your own server" });
  expect(await server.options({ target: "server" }, undefined)).toMatchObject({ regions: [], zones: [], sizes: [], dnsZones: [] });
  await expect(server.verify({ target: "digitalocean", token: "t" })).rejects.toThrow();
});
