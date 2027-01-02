import { DEPLOYER } from "../../src/products";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TARGET_IDS, type EmailSettings, type SettingsInput, type SignInSettings, type TargetId } from "../../src/shared/contract";
import { LIBRARY } from "../../src/renderer/fake-api";
import { extraEnv, listAwsProfiles, validateSettings } from "../../src/targets/index";
import { settings } from "./helpers";

const oidc = (over: Partial<Extract<SignInSettings, { kind: "oidc" }>> = {}): SignInSettings => ({
  kind: "oidc", issuer: "https://id.example.com/realms/team", clientId: "draftmesh", name: "Example ID", ...over,
});

const env = (of: SettingsInput, secret: string) =>
  extraEnv({ product: "draftmesh", definition: null, repository: "https://github.com/GordoLabs/draftmesh_oss", branch: "main", settings: of }, secret);

describe("validateSettings", () => {
  it.each<[string, Partial<SettingsInput>]>([
    ["defaults", {}],
    ["deep domain in its zone", { domain: "docs.staging.example.com", dnsZone: "example.com" }],
    ["domain that is the zone", { domain: "example.com", dnsZone: "example.com" }],
    ["domain at a DNS provider", { dnsHost: { provider: "cloudflare", zone: { id: "1", name: "example.com" }, proxied: true } }],
    ["one-letter name", { name: "d" }],
    ["40-character name", { name: "d".repeat(40) }],
    ["smallest disk", { diskGb: 10 }],
    ["largest disk", { diskGb: 1000 }],
    ["custom image", { image: { kind: "custom", image: "registry.example.com:5000/draftmesh@sha256:abc" } }],
    ["oidc", { signIn: oidc(), clientSecret: "" }],
    ["an Entra tenant", { signIn: oidc({ issuer: "https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0" }), clientSecret: "s" }],
    ["oidc without a name", { signIn: oidc({ name: "" }), clientSecret: "s$cret\"" }],
  ])("accepts %s", (_, over) => {
    expect(validateSettings("digitalocean", settings(over))).toEqual({});
  });

  it.each<[string, Partial<SettingsInput>, string]>([
    ["empty domain", { domain: "" }, "domain"],
    ["domain outside the one at the DNS provider", { dnsHost: { provider: "cloudflare", zone: { id: "1", name: "ample.com" }, proxied: true } }, "dnsHost"],
    ["a proxy at a provider without one", { dnsHost: { provider: "hetzner", zone: { id: "1", name: "example.com" }, proxied: true } }, "dnsHost"],
    ["two owners of one record", { dnsZone: "example.com", dnsHost: { provider: "digitalocean", zone: { id: "example.com", name: "example.com" }, proxied: false } }, "dnsHost"],
    ["scheme", { domain: "https://docs.example.com" }, "domain"],
    ["port", { domain: "docs.example.com:8443" }, "domain"],
    ["upper case", { domain: "Docs.example.com" }, "domain"],
    ["no dot", { domain: "localhost" }, "domain"],
    ["IP address", { domain: "203.0.113.7" }, "domain"],
    ["leading dash", { domain: "-docs.example.com" }, "domain"],
    ["trailing line break", { domain: "docs.example.com\n" }, "domain"],
    ["64-character label", { domain: `${"a".repeat(64)}.example.com` }, "domain"],
    ["empty name", { name: "" }, "name"],
    ["41-character name", { name: "d".repeat(41) }, "name"],
    ["name starting with a digit", { name: "1docs" }, "name"],
    ["name ending with a dash", { name: "docs-" }, "name"],
    ["no region", { region: "" }, "region"],
    ["no size", { size: "" }, "size"],
    ["small disk", { diskGb: 9 }, "diskGb"],
    ["large disk", { diskGb: 1001 }, "diskGb"],
    ["fractional disk", { diskGb: 20.5 }, "diskGb"],
    ["NaN disk", { diskGb: Number.NaN }, "diskGb"],
    ["another zone", { dnsZone: "example.org" }, "dnsZone"],
    ["zone matching only as text", { domain: "docs.myexample.com", dnsZone: "example.com" }, "dnsZone"],
    ["empty custom image", { image: { kind: "custom", image: "" } }, "image"],
    ["image with a quote", { image: { kind: "custom", image: "a'b" } }, "image"],
    ["http issuer", { signIn: oidc({ issuer: "http://id.example.com" }) }, "issuer"],
    ["issuer that is no URL", { signIn: oidc({ issuer: "id.example.com" }) }, "issuer"],
    ["an Entra tenant that is no ID", { signIn: oidc({ issuer: "https://login.microsoftonline.com/common/v2.0" }) }, "issuer"],
    ["issuer without a full host name", { signIn: oidc({ issuer: "https://example" }) }, "issuer"],
    ["issuer with a query", { signIn: oidc({ issuer: "https://id.example.com/?a=1" }) }, "issuer"],
    ["issuer with a quote", { signIn: oidc({ issuer: "https://id.example.com/o'k" }) }, "issuer"],
    ["no client id", { signIn: oidc({ clientId: "" }) }, "clientId"],
    ["client id with a space", { signIn: oidc({ clientId: "a b" }) }, "clientId"],
    ["long provider name", { signIn: oidc({ name: "n".repeat(61) }) }, "oidcName"],
    ["provider name with a quote", { signIn: oidc({ name: "Pat's ID" }) }, "oidcName"],
    ["secret with a quote", { signIn: oidc(), clientSecret: "a'b" }, "clientSecret"],
    ["secret with a line break", { signIn: oidc(), clientSecret: "a\nb" }, "clientSecret"],
    ["secret ending in a backslash", { signIn: oidc(), clientSecret: "ab\\" }, "clientSecret"],
  ])("refuses %s", (_, over, field) => {
    const errors = validateSettings("digitalocean", settings(over));
    expect(Object.keys(errors)).toEqual([field]);
    expect(errors[field]).toMatch(/\.$/);
  });

  it("wants a zone of the chosen region on Google Cloud, and nothing about the machine on a server", () => {
    const gcp = { region: "us-central1", size: "e2-medium" };
    expect(validateSettings("gcp", settings({ ...gcp, zone: "us-central1-a", dnsZone: "example-com" }))).toEqual({});
    for (const zone of ["", "us-east1-b", "us-central1-"]) {
      expect(Object.keys(validateSettings("gcp", settings({ ...gcp, zone })))).toEqual(["zone"]);
    }
    expect(validateSettings("server", settings({ name: "", region: "", size: "", diskGb: 0 }))).toEqual({});
    expect(Object.keys(validateSettings("server", settings({ domain: "" })))).toEqual(["domain"]);
  });
});

it("keeps to the names AWS allows a security group", () => {
  const aws = { region: "us-east-1", size: "t3.medium", dnsZone: "Z1" };
  expect(validateSettings("aws", settings({ ...aws, name: "sgdocs" }))).toEqual({});
  for (const name of ["sg", "sg-docs"]) expect(Object.keys(validateSettings("aws", settings({ ...aws, name })))).toEqual(["name"]);
});

describe("WorkOS sign-in", () => {
  const workos = (over: Partial<Extract<SignInSettings, { kind: "workos" }>> = {}): SignInSettings => ({
    kind: "workos", clientId: "client_example", organizationId: "org_example", joinRole: "editor", authkitDomain: "example.authkit.app", name: "Acme", ...over,
  });

  it("accepts good settings and marks the field that is wrong", () => {
    const errors = (over: Parameters<typeof workos>[0], clientSecret = "sk_example") =>
      Object.keys(validateSettings("server", settings({ signIn: workos(over), clientSecret })));
    expect(errors({})).toEqual([]);
    expect(errors({ organizationId: "", authkitDomain: "", name: "" })).toEqual([]);
    expect(errors({ clientId: "" })).toEqual(["clientId"]);
    expect(errors({ organizationId: "Acme" })).toEqual(["organizationId"]);
    expect(errors({ authkitDomain: "https://example.authkit.app" })).toEqual(["authkitDomain"]);
    expect(errors({ name: "Pat's" })).toEqual(["oidcName"]);
    expect(errors({}, "sk example")).toEqual(["clientSecret"]);
  });

  it("gives the server its settings", () => {
    const given = env(settings({ signIn: workos() }), "sk_example");
    expect(given).toEqual({
      DRAFTMESH_AUTH_PROVIDER: "workos",
      DRAFTMESH_WORKOS_CLIENT_ID: "client_example",
      DRAFTMESH_WORKOS_API_KEY: "sk_example",
      DRAFTMESH_WORKOS_ORGANIZATION_ID: "org_example",
      DRAFTMESH_WORKOS_JOIN_ROLE: "editor",
      DRAFTMESH_WORKOS_AUTHKIT_DOMAIN: "example.authkit.app",
      DRAFTMESH_WORKOS_NAME: "Acme",
    });
    expect(Object.keys(env(settings({ signIn: workos({ organizationId: "", authkitDomain: "", name: "" }) }), "sk_example")).sort()).toEqual([
      "DRAFTMESH_AUTH_PROVIDER", "DRAFTMESH_WORKOS_API_KEY", "DRAFTMESH_WORKOS_CLIENT_ID",
    ]);
  });
});

describe("a Deployer", () => {
  const networks = (...allowedNetworks: string[]) => validateSettings("server", settings({ allowedNetworks }), DEPLOYER).allowedNetworks;

  it("takes addresses and ranges, and names the one that is wrong", () => {
    expect(networks()).toBeUndefined();
    expect(networks("203.0.113.0/24", "198.51.100.7", "2001:db8::/32")).toBeUndefined();
    for (const wrong of ["office", "203.0.113.0/33", "203.0.113.0/", "203.0.113.0/24/1", "203.0.113", "fe80::1%eth0"]) {
      expect(networks("203.0.113.0/24", wrong)).toContain(`"${wrong}"`);
    }
  });

  it("gets its networks", () => {
    const deployer = { product: "deployer", definition: null, repository: "https://github.example.com/team/draftmesh", branch: "stable" } as const;
    expect(extraEnv({ ...deployer, settings: settings({ allowedNetworks: ["203.0.113.0/24", "2001:db8::/32"] }) }, undefined)).toEqual({
      DRAFTMESH_DEPLOYER_ALLOWED_NETWORKS: "203.0.113.0/24,2001:db8::/32",
    });
    expect(extraEnv({ ...deployer, settings: settings() }, undefined)).not.toHaveProperty("DRAFTMESH_DEPLOYER_ALLOWED_NETWORKS");
  });
});

describe("extraEnv", () => {
  it("is empty for builtin sign-in, and carries the oidc settings", () => {
    expect(env(settings(), "left over")).toEqual({});
    expect(env(settings({ signIn: oidc() }), "shh")).toEqual({
      DRAFTMESH_AUTH_PROVIDER: "oidc",
      DRAFTMESH_OIDC_ISSUER: "https://id.example.com/realms/team",
      DRAFTMESH_OIDC_CLIENT_ID: "draftmesh",
      DRAFTMESH_OIDC_CLIENT_SECRET: "shh",
      DRAFTMESH_OIDC_NAME: "Example ID",
    });
  });

  it("leaves out what is empty: the server refuses a blank name or secret", () => {
    expect(Object.keys(env(settings({ signIn: oidc({ name: " " }) }), "")).sort()).toEqual([
      "DRAFTMESH_AUTH_PROVIDER", "DRAFTMESH_OIDC_CLIENT_ID", "DRAFTMESH_OIDC_ISSUER",
    ]);
  });
});

describe("listAwsProfiles", () => {
  it("reads profile names from both files, default first, and nothing else", async () => {
    const home = mkdtempSync(join(tmpdir(), "dm-aws-"));
    try {
      expect(await listAwsProfiles(home)).toEqual([]);
      mkdirSync(join(home, ".aws"));
      writeFileSync(join(home, ".aws", "config"), '[sso-session corp]\n[profile work] # note\nregion = x\n[profile "two words"]\n[services s]\n[default]\n');
      writeFileSync(join(home, ".aws", "credentials"), "[work]\r\naws_secret_access_key = [not-a-profile]\r\n [ci]\r\n");
      expect(await listAwsProfiles(home)).toEqual(["default", "ci", "two words", "work"]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

it("takes a project name that the provider takes", () => {
  const errorOf = (target: "digitalocean" | "aws", name: string) =>
    validateSettings(target, settings({ ...(target === "aws" ? { region: "us-east-1", size: "t3.medium" } : {}), project: { id: "", name } })).project;
  for (const target of ["digitalocean", "aws"] as const) {
    expect(errorOf(target, "Client sites 2")).toBeUndefined();
    expect(errorOf(target, "  ")).toContain("Enter a name");
    expect(errorOf(target, "a".repeat(300))).toContain("at most");
  }
  expect(errorOf("digitalocean", "R&D")).toBeUndefined();
  expect(errorOf("aws", "R&D")).toContain("only letters");
  expect(validateSettings("digitalocean", settings())).not.toHaveProperty("project");
});

describe("email", () => {
  const ses = (over: object = {}): EmailSettings => ({ kind: "ses", region: "us-east-1", username: "AKIAEXAMPLEEXAMPLE00", from: "Docs <docs@example.com>", ...over });
  const smtp = (over: object = {}): EmailSettings => ({ kind: "smtp", host: "smtp.example.com", port: 2525, security: "starttls", username: "docs", from: "docs@example.com", ...over });
  const wrong = (email: EmailSettings, password?: string) =>
    Object.keys(validateSettings("server", settings({ email, ...(password ? { secretAnswers: { emailPassword: password } } : {}) })));
  const sent = (email: EmailSettings | null) =>
    extraEnv({ product: "draftmesh", definition: null, repository: "https://github.com/GordoLabs/draftmesh_oss", branch: "main", settings: settings({ email }) }, undefined, { emailPassword: "example" });

  it("accepts good settings and marks the field that is wrong", () => {
    expect(wrong(ses())).toEqual([]);
    expect(wrong(ses({ from: "docs@example.com" }), "B".repeat(44))).toEqual([]);
    expect(wrong(ses({ region: "mars-1" }))).toEqual(["emailRegion"]);
    expect(wrong(ses({ username: "docs@example.com" }))).toEqual(["emailUsername"]);
    expect(wrong(ses({ from: "Docs" }))).toEqual(["emailFrom"]);
    expect(wrong(ses({ from: "O'Hara <docs@example.com>" }))).toEqual(["emailFrom"]);
    expect(wrong(smtp({ username: "" }))).toEqual([]);
    expect(wrong(smtp({ host: "smtp://smtp.example.com" }))).toEqual(["emailHost"]);
    expect(wrong(smtp({ port: 70000 }))).toEqual(["emailPort"]);
    expect(wrong(smtp(), "it's")).toEqual(["answer.emailPassword"]);
  });

  it("has to be there for a product that does not work without", () => {
    const check = (required: boolean, email: EmailSettings | null) =>
      validateSettings("server", settings({ email }), { ...DEPLOYER, env: {}, email: { required, env: { SMTP_HOST: "{host}" } } });
    expect(check(false, null)).toEqual({});
    expect(check(true, ses())).toEqual({});
    expect(check(true, null)).toEqual({ email: "The Deployer does not work without email. Choose a mail service." });
  });

  it("notices an AWS secret access key, which Amazon SES would refuse", () => {
    expect(wrong(ses(), "k".repeat(40))).toEqual(["answer.emailPassword"]);
    expect(wrong(smtp(), "k".repeat(40))).toEqual([]);
  });

  it("takes the Mail Manager credentials of Amazon SES, which work only at their own endpoint", () => {
    const endpoint = "example123.fips.wmjb.mail-manager-smtp.amazonaws.com";
    const username = "inp-0123456789abcdef01234567";
    expect(wrong(ses({ username, endpoint }), "Aa1!" + "k".repeat(36))).toEqual([]);
    // The person may have chosen this one, so it can look like anything.
    expect(wrong(ses({ username, endpoint }), "k".repeat(40))).toEqual([]);
    expect(wrong(ses({ username }))).toEqual(["emailEndpoint"]);
    expect(wrong(ses({ username, endpoint: "mail-manager-smtp.amazonaws.com.example.com" }))).toEqual(["emailEndpoint"]);
    expect(wrong(ses({ username: "inp-", endpoint }))).toEqual(["emailUsername"]);
    expect(sent(ses({ username, endpoint }))).toMatchObject({
      DRAFTMESH_EMAIL_HOST: endpoint, DRAFTMESH_EMAIL_PORT: "587", DRAFTMESH_EMAIL_SECURITY: "starttls", DRAFTMESH_EMAIL_USERNAME: username,
    });
  });

  it("gives the server its settings, on a port that clouds leave open", () => {
    expect(sent(null)).toEqual({});
    expect(sent(ses())).toEqual({
      DRAFTMESH_EMAIL_HOST: "email-smtp.us-east-1.amazonaws.com", DRAFTMESH_EMAIL_PORT: "2587", DRAFTMESH_EMAIL_SECURITY: "starttls",
      DRAFTMESH_EMAIL_USERNAME: "AKIAEXAMPLEEXAMPLE00", DRAFTMESH_EMAIL_PASSWORD: "example", DRAFTMESH_EMAIL_FROM: "Docs <docs@example.com>",
    });
    // DraftMesh refuses a password without a user name.
    expect(sent(smtp({ username: "" }))).toEqual({
      DRAFTMESH_EMAIL_HOST: "smtp.example.com", DRAFTMESH_EMAIL_PORT: "2525", DRAFTMESH_EMAIL_SECURITY: "starttls", DRAFTMESH_EMAIL_FROM: "docs@example.com",
    });
  });
});

describe("data that is not on the server", () => {
  const database = { kind: "own" as const, engine: "postgres" as const, host: "db.example.com", port: 5432, name: "library", username: "app", tls: true };
  const storage = { kind: "own" as const, endpoint: "https://s3.example.com", region: "us-east-1", bucket: "uploads", accessKeyId: "AKIAEXAMPLE" };
  const errors = (over: Partial<SettingsInput>, target: TargetId = "digitalocean") => Object.keys(validateSettings(target, settings(over), LIBRARY));

  it("takes a database and a storage of the user's own, on any target", () => {
    for (const target of TARGET_IDS) expect(errors({ database, storage, ...(target === "gcp" ? { zone: "nyc3-a" } : {}) }, target)).toEqual([]);
    expect(errors({ database: { ...database, host: "10.0.0.5" }, storage: { ...storage, endpoint: "http://10.0.0.6:3900" } })).toEqual([]);
  });

  it.each<[string, Partial<SettingsInput>, string]>([
    ["an address instead of a name", { database: { ...database, host: "https://db.example.com" } }, "databaseHost"],
    ["the product's own container", { database: { ...database, host: "localhost" } }, "databaseHost"],
    ["a port that is none", { database: { ...database, port: 0 } }, "databasePort"],
    ["no name", { database: { ...database, name: "" } }, "databaseName"],
    ["a quote in the user name", { database: { ...database, username: "a'b" } }, "databaseUsername"],
    ["a quote in the password", { database, secretAnswers: { databasePassword: "a'b" } }, "answer.databasePassword"],
    ["another kind than the product knows", { database: { ...database, engine: "mongodb" } }, "database"],
    ["an endpoint with the bucket", { storage: { ...storage, endpoint: "https://s3.example.com/uploads" } }, "storageEndpoint"],
    ["an endpoint in the container", { storage: { ...storage, endpoint: "http://127.0.0.1:9000" } }, "storageEndpoint"],
    ["a bucket in capitals", { storage: { ...storage, bucket: "Uploads" } }, "storageBucket"],
    ["a managed storage where the app makes none", { storage: { kind: "managed" } }, "storage"],
  ])("refuses %s", (_what, over, field) => expect(errors(over)).toEqual([field]));

  it("makes a data server on any cloud, for a database that the product knows", () => {
    const machine = { kind: "machine" as const, engine: "mysql" as const, size: "s-2vcpu-4gb", diskGb: 20 };
    for (const target of TARGET_IDS) expect(errors({ database: machine, ...(target === "gcp" ? { zone: "nyc3-a" } : {}) }, target)).toEqual(target === "server" ? ["database"] : []);
    expect(errors({ database: { ...machine, engine: "mongodb" } })).toEqual(["database"]);
    expect(errors({ database: { ...machine, size: "", diskGb: 5 } }).sort()).toEqual(["databaseDisk", "databaseSize"]);
  });

  it("makes databases at every cloud, and storage at AWS and Google Cloud", () => {
    const managed = { database: { kind: "managed" as const, size: "db-s-1vcpu-1gb" }, storage: { kind: "managed" as const }, zone: "nyc3-a" };
    for (const target of ["aws", "gcp"] as const) expect(errors(managed, target)).toEqual([]);
    for (const target of ["digitalocean", "azure"] as const) expect(errors(managed, target)).toEqual(["storage"]);
    expect(errors(managed, "server")).toEqual(["database", "storage"]);
  });

  it("does not ask about it for a product that can't use it", () => {
    expect(validateSettings("digitalocean", settings({ database: { ...database, host: "" }, storage: { kind: "managed" } }))).toEqual({});
  });
});
