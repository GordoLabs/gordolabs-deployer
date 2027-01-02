import { generateKeyPairSync } from "node:crypto";
import { createLocalJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify, type JSONWebKeySet } from "jose";
import { describe, expect, it, vi } from "vitest";
import { createTargets } from "../../src/targets/index";
import { publicGoogleKey } from "../../src/targets/gcp-sign-in";
import { GOOGLE_ISSUER, GOOGLE_SUBJECT } from "../../src/shared/google";
import { calls, context, failure, fakeFetch, inOwnZone, RECORD_CASES, settings, type Route } from "./helpers";
import { USAGE } from "../../src/shared/contract";
import { pickSize, suggest } from "../../src/shared/suggest";

const privateKey = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const KEY_LINE = privateKey.split("\n")[1]!;
const ACCESS = "fake-access-token";
const SECRETS = [KEY_LINE, ACCESS];
const file = {
  type: "service_account", project_id: "my-project-id", private_key_id: "kid1", private_key: privateKey,
  client_email: "deployer@my-project-id.example.com", token_uri: "https://evil.example.com/token",
};
const credentials = { target: "gcp", serviceAccountJson: JSON.stringify(file) } as const;

const COMPUTE = "GET /compute/v1/projects/my-project-id";
const DNS = "GET /dns/v1/projects/my-project-id/managedZones";
const TOKEN = { "POST /token": { body: { access_token: ACCESS } } };
const adapter = (routes: Record<string, Route | ((url: URL) => Route)>) => {
  const fetchFn = fakeFetch({ ...TOKEN, ...routes });
  return { fetchFn, gcp: createTargets({ fetchFn }).gcp };
};
const refused = (reason: string, status = 403): Route => ({ status, body: { error: { code: status, details: [{ reason }] } } });

describe("verify", () => {
  it("signs in at Google's own address, whatever the file says", async () => {
    const { gcp, fetchFn } = adapter({ [COMPUTE]: {} });
    expect(await gcp.verify(credentials)).toEqual({ accountId: "my-project-id", accountLabel: "Project my-project-id" });
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe("https://oauth2.googleapis.com/token");
    const assertion = (init!.body as URLSearchParams).get("assertion")!;
    expect(decodeProtectedHeader(assertion)).toMatchObject({ alg: "RS256", kid: "kid1" });
    expect(decodeJwt(assertion)).toMatchObject({ iss: file.client_email, aud: "https://oauth2.googleapis.com/token" });
    expect(JSON.parse(gcp.env(credentials).GOOGLE_CREDENTIALS!)).toMatchObject({ private_key: privateKey, token_uri: "https://oauth2.googleapis.com/token" });
  });

  it.each([
    ["not JSON", `{ ${KEY_LINE}`],
    ["null", "null"],
    ["a user's sign-in", JSON.stringify({ ...file, type: "authorized_user" })],
    ["no project", JSON.stringify({ ...file, project_id: undefined })],
  ])("refuses a file that is %s, and mentions the organization's policy", async (_, serviceAccountJson) => {
    const { gcp, fetchFn } = adapter({});
    const { user } = await failure(gcp.verify({ target: "gcp", serviceAccountJson }), SECRETS);
    expect(user.hint).toContain("organization's policy");
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it("refuses a damaged private key", async () => {
    const serviceAccountJson = JSON.stringify({ ...file, private_key: KEY_LINE });
    expect((await failure(adapter({}).gcp.verify({ target: "gcp", serviceAccountJson }), SECRETS)).user.title).toMatch(/damaged/);
  });

  it.each<[string, Record<string, Route>, RegExp]>([
    ["a deleted key", { "POST /token": { status: 400, body: { error: "invalid_grant", error_description: "Invalid JWT Signature." } } }, /did not accept/],
    ["a wrong clock", { "POST /token": { status: 400, body: { error_description: "Invalid JWT: Token must be a short-lived token" } } }, /clock/],
    ["a disabled API", { [COMPUTE]: refused("SERVICE_DISABLED") }, /Compute Engine API is turned off/],
    ["the older disabled answer", { [COMPUTE]: { status: 403, body: { error: { errors: [{ reason: "accessNotConfigured" }] } } } }, /Compute Engine API is turned off/],
    ["no billing", { [COMPUTE]: refused("BILLING_DISABLED") }, /billing/],
    ["no permission", { [COMPUTE]: refused("forbidden") }, /not allowed/],
    ["401", { [COMPUTE]: { status: 401 } }, /did not accept/],
    ["no project", {}, /could not find/],
    ["a server error", { [COMPUTE]: { status: 503 } }, /\(503\)/],
  ])("maps %s", async (_, routes, title) => {
    expect((await failure(adapter(routes).gcp.verify(credentials), SECRETS)).user.title).toMatch(title);
  });

  it("maps a network failure", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockRejectedValue(new Error(ACCESS));
    expect((await failure(createTargets({ fetchFn }).gcp.verify(credentials), SECRETS)).user.title).toMatch(/Could not reach/);
  });
});

describe("options", () => {
  const zone = (name: string, status = "UP") => ({ name, status });
  const zones = (url: URL): Route =>
    url.searchParams.get("pageToken") === "p2"
      ? { body: { items: [zone("europe-west1-b"), zone("us-central1-a"), zone("us-central1-ai1a")] } }
      : { body: { items: [zone("us-central1-f"), zone("us-east1-b", "DOWN")], nextPageToken: "p2" } };

  it("offers the ordinary zones that are up, and public DNS zones", async () => {
    const { gcp } = adapter({
      [`${COMPUTE}/zones`]: zones,
      [DNS]: { body: { managedZones: [{ name: "example-com", dnsName: "example.com.", visibility: "public" }, { name: "inner", dnsName: "corp.", visibility: "private" }] } },
    });
    const o = await gcp.options(credentials, undefined);
    expect(o.regions.map((r) => r.value)).toEqual(["europe-west1", "us-central1"]);
    expect(o.zones.map((z) => z.value)).toEqual(["us-central1-a", "us-central1-f"]);
    expect(o.defaults).toEqual({ region: "us-central1", zone: "us-central1-a", size: "e2-medium" });
    expect(o.dnsZones).toEqual([{ value: "example-com", label: "example.com", detail: "example-com" }]);
    expect(o.sizes.every((s) => s.memoryMb! >= 2048)).toBe(true);
    // One for each answer about the number of people.
    const usage = { agents: "none", loss: "bearable", files: "few", has: "none" } as const;
    expect(USAGE.people.map((people) => pickSize(o.sizes, suggest({ ...usage, people }, { memoryGb: 2, database: null, storage: null }, "gcp"))))
      .toEqual(["e2-small", "e2-small", "e2-medium", "e2-standard-4", "n2-standard-4", "n2-standard-8"]);
    expect((await gcp.options(credentials, "europe-west1")).defaults.zone).toBe("europe-west1-b");
  });

  it("goes on without DNS zones when that API is off", async () => {
    const o = await adapter({ [`${COMPUTE}/zones`]: zones, [DNS]: refused("SERVICE_DISABLED") }).gcp.options(credentials, undefined);
    expect(o.dnsZones).toEqual([]);
    expect(o.dnsNotice).toContain("only if your domain is managed at");
  });
});

describe("prepare", () => {
  const network = `${COMPUTE}/global/networks/default`;
  const ready = {
    [network]: { body: { autoCreateSubnetworks: true } },
    [`${COMPUTE}/zones/us-central1-a/machineTypes/e2-medium`]: {},
    [`${DNS}/example-com`]: { body: { name: "example-com", dnsName: "example.com." } },
    [`${DNS}/example-com/rrsets`]: { body: { rrsets: [] } },
  };
  const ctx = (dnsZone = "", over = {}) =>
    context("gcp", credentials, { settings: settings({ region: "us-central1", zone: "us-central1-a", size: "e2-medium", dnsZone }), ...over });

  it("passes on a clean project and changes nothing in it", async () => {
    const { gcp, fetchFn } = adapter(ready);
    expect(await gcp.prepare(ctx("example-com"))).toEqual({});
    expect(calls(fetchFn, "POST")).toEqual(["/token"]);
  });

  it.each<[string, Record<string, Route>, string, RegExp]>([
    ["no default network", { [network]: { status: 404 } }, "", /no network named "default"/],
    ["a custom-mode default network", { [network]: { body: { autoCreateSubnetworks: false } } }, "", /no automatic subnets/],
    ["a size the zone lacks", { [`${COMPUTE}/zones/us-central1-a/machineTypes/e2-medium`]: { status: 404 } }, "", /does not offer/],
    ["a server of that name", { [`${COMPUTE}/zones/us-central1-a/instances/draftmesh`]: {} }, "", /server named "draftmesh"/],
    ["a disk of that name", { [`${COMPUTE}/zones/us-central1-a/disks/draftmesh-data`]: {} }, "", /disk named/],
    ["an address of that name", { [`${COMPUTE}/regions/us-central1/addresses/draftmesh`]: {} }, "", /address named/],
    ["a firewall rule of that name", { [`${COMPUTE}/global/firewalls/draftmesh-web`]: {} }, "", /firewall rule named/],
    ["the name of the rule for a limited site", { [`${COMPUTE}/global/firewalls/draftmesh-deny-web`]: {} }, "", /firewall rule named/],
    ["the other firewall rule's name", { [`${COMPUTE}/global/firewalls/draftmesh-deny-ssh`]: {} }, "", /firewall rule named/],
    ["a zone for another domain", { [`${DNS}/example-com`]: { body: { dnsName: "example.org." } } }, "example-com", /cannot hold/],
    ["a deleted zone", { [`${DNS}/example-com`]: { status: 404 } }, "example-com", /no longer exists/],
    ["DNS turned off", { [`${DNS}/example-com`]: refused("SERVICE_DISABLED") }, "example-com", /Cloud DNS API is turned off/],
    ["an existing record", { [`${DNS}/example-com/rrsets`]: { body: { rrsets: [{ type: "CNAME" }] } } }, "example-com", /already a DNS record/],
  ])("stops at %s", async (_, routes, dnsZone, title) => {
    expect((await failure(adapter({ ...ready, ...routes }).gcp.prepare(ctx(dnsZone)), SECRETS)).user.title).toMatch(title);
  });

  it.each(RECORD_CASES)("an existing record, with %s", async (_, over, stops) => {
    const { gcp } = adapter({ ...ready, [`${DNS}/example-com/rrsets`]: { body: { rrsets: [{ type: "A" }] } } });
    const run = gcp.prepare(ctx("example-com", { ...over, ...inOwnZone(over, "example-com") }));
    if (stops) expect((await failure(run, SECRETS)).user.title).toContain("already a DNS record");
    else await expect(run).resolves.toEqual({});
  });

  describe("with a managed database and storage", () => {
    const settingsOf = settings({
      region: "us-central1", zone: "us-central1-a", size: "e2-medium", database: { kind: "managed", size: "db-custom-1-3840" }, storage: { kind: "managed" },
    });
    const P = "/v1/projects/my-project-id";
    const all = { ...ready, [`GET ${P}/instances`]: {}, "GET /storage/v1/b": {}, "GET /storage/v1/projects/my-project-id/hmacKeys": {}, [`GET ${P}/serviceAccounts`]: {} };
    const run = (routes: Record<string, Route>, over = {}) => adapter({ ...all, ...routes }).gcp.prepare(context("gcp", credentials, { settings: settingsOf, ...over }));

    it("passes when everything is turned on, whether or not the account may look at the Service Directory", async () => {
      await expect(run({})).resolves.toEqual({});
      await expect(run({ [`GET ${P}/locations/us-central1/namespaces`]: refused("forbidden") })).resolves.toEqual({});
    });

    it.each<[string, string, Route, RegExp, RegExp]>([
      ["Cloud SQL turned off", `GET ${P}/instances`, refused("SERVICE_DISABLED"), /Cloud SQL Admin API is turned off/, /button/],
      ["no role for Cloud SQL", `GET ${P}/instances`, refused("forbidden"), /not allowed/, /Cloud SQL Admin/],
      ["the Service Directory turned off", `GET ${P}/locations/us-central1/namespaces`, refused("SERVICE_DISABLED"), /Service Directory API is turned off/, /button/],
      ["no role for the keys of the storage", "GET /storage/v1/projects/my-project-id/hmacKeys", refused("forbidden"), /not allowed/, /Storage HMAC Key Admin/],
      ["IAM turned off", `GET ${P}/serviceAccounts`, refused("SERVICE_DISABLED"), /IAM\) API is turned off/, /button/],
      ["an address of that name", `${COMPUTE}/regions/us-central1/addresses/draftmesh-db`, {}, /address named/, /./],
      ["a forwarding rule of that name", `${COMPUTE}/regions/us-central1/forwardingRules/draftmesh-db`, {}, /forwarding rule named/, /./],
    ])("stops at %s", async (_, path, route, title, hint) => {
      const { user } = await failure(run({ [path]: route }), SECRETS);
      expect(user.title).toMatch(title);
      expect(user.hint).toMatch(hint);
    });

    it("asks nothing of that for a deployment that runs", async () => {
      await expect(run({ [`GET ${P}/instances`]: refused("forbidden") }, { hasResources: true, applied: true, everApplied: true })).resolves.toEqual({});
    });
  });

  it("does not trip over its own resources", async () => {
    const { gcp } = adapter({ ...ready, [`${COMPUTE}/zones/us-central1-a/instances/draftmesh`]: {} });
    await expect(gcp.prepare(ctx("", { hasResources: true }))).resolves.toEqual({});
  });
});

it("refuses a name that Google would not take for a bucket", () => {
  const { gcp } = adapter({});
  const errors = (name: string, storage: { kind: "managed" } | null) => Object.keys(gcp.validate(settings({ region: "us-central1", zone: "us-central1-a", name, storage })));
  expect(errors("my-google-docs", { kind: "managed" })).toEqual(["name"]);
  expect(errors("my-google-docs", null)).toEqual([]);
  expect(errors("docs", { kind: "managed" })).toEqual([]);
});

describe("without a key file", () => {
  const PROVIDER = "projects/123456789012/locations/global/workloadIdentityPools/deployer/providers/deployer";
  const EMAIL = "deployer@my-project-id.iam.gserviceaccount.com";
  const federated = { target: "gcp", identityProvider: `https://iam.googleapis.com/${PROVIDER}`, serviceAccount: EMAIL, privateKey } as const;
  const IMPERSONATE = `POST /v1/projects/-/serviceAccounts/${encodeURIComponent(EMAIL)}:generateAccessToken`;
  const signIn = { "POST /v1/token": { body: { access_token: "exchanged-token" } }, [IMPERSONATE]: { body: { accessToken: ACCESS } } };
  const secrets = [...SECRETS, "exchanged-token"];

  it("signs with the key whose public half Google has, and then acts as the service account", async () => {
    const { gcp, fetchFn } = adapter({ ...signIn, [COMPUTE]: {} });
    expect(await gcp.verify(federated)).toEqual({ accountId: "my-project-id", accountLabel: "Project my-project-id" });
    const [exchange, impersonate, ask] = fetchFn.mock.calls.map(([url, init]) => ({ url: String(url), headers: new Headers(init?.headers), body: init?.body ? JSON.parse(String(init.body)) as Record<string, string> : {} }));
    expect(exchange!.url).toBe("https://sts.googleapis.com/v1/token");
    expect(exchange!.body.audience).toBe(`//iam.googleapis.com/${PROVIDER}`);
    // Checked as Google does it, with nothing but the file that the user has uploaded there.
    const keys = createLocalJWKSet(JSON.parse(publicGoogleKey(privateKey).json) as JSONWebKeySet);
    const { payload } = await jwtVerify(exchange!.body.subjectToken!, keys, { issuer: GOOGLE_ISSUER, subject: GOOGLE_SUBJECT, audience: `https://iam.googleapis.com/${PROVIDER}`, requiredClaims: ["iat", "exp"] });
    expect(payload.exp! - payload.iat!).toBeLessThanOrEqual(86_400);
    expect(impersonate!.url).toContain("https://iamcredentials.googleapis.com/");
    expect(impersonate!.headers.get("authorization")).toBe("Bearer exchanged-token");
    expect(ask!.headers.get("authorization")).toBe(`Bearer ${ACCESS}`);
  });

  it("gives Google the public half only", () => {
    const { json } = publicGoogleKey(privateKey);
    for (const key of (JSON.parse(json) as { keys: object[] }).keys) for (const secret of ["d", "p", "q", "dp", "dq", "qi"]) expect(key).not.toHaveProperty(secret);
  });

  it("gives Terraform a token of an hour instead of a key, and hides the key from its output", async () => {
    const { gcp } = adapter(signIn);
    expect(gcp.env(federated)).toEqual({});
    expect(await gcp.session!(federated)).toEqual({ GOOGLE_OAUTH_ACCESS_TOKEN: ACCESS });
    expect(await gcp.session!(credentials)).toEqual({});
    expect(gcp.secretsOf(federated)).toEqual(expect.arrayContaining([privateKey, KEY_LINE]));
    expect(gcp.vars(context("gcp", federated, { settings: settings() }), {}).project).toBe("my-project-id");
  });

  it.each([["as copied", `https://iam.googleapis.com/${PROVIDER}`], ["in its other form", ` //iam.googleapis.com/${PROVIDER} `], ["the name alone", PROVIDER]])("takes the address of the provider %s", async (_, identityProvider) => {
    await expect(adapter({ ...signIn, [COMPUTE]: {} }).gcp.verify({ ...federated, identityProvider })).resolves.toMatchObject({ accountId: "my-project-id" });
  });

  it.each([
    [{ identityProvider: `https://evil.example.com/${PROVIDER}` }, /not the address of an identity provider/],
    [{ identityProvider: "https://iam.googleapis.com/projects/1/locations/global/workloadIdentityPools/deployer" }, /not the address of an identity provider/],
    [{ serviceAccount: "somebody@example.com" }, /not the email address of a service account/],
  ])("sends nothing for %o", async (over, title) => {
    const { gcp, fetchFn } = adapter(signIn);
    expect((await failure(gcp.verify({ ...federated, ...over }), secrets)).user.title).toMatch(title);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  const said = (error: string, error_description: string): Route => ({ status: 400, body: { error, error_description } });
  it.each<[string, Record<string, Route>, RegExp]>([
    ["a provider that is not there", { "POST /v1/token": said("invalid_target", "The target service indicated by the audience parameters is invalid.") }, /does not know this identity provider/],
    ["a provider for another audience", { "POST /v1/token": said("invalid_grant", "The audience in ID Token [x] does not match the expected audience y.") }, /another audience/],
    ["a key that is not there", { "POST /v1/token": said("invalid_grant", "Invalid ID Token signature.") }, /does not have the app's public key/],
    ["another issuer", { "POST /v1/token": said("invalid_grant", "The issuer in ID Token x does not match the expected ones.") }, /does not have the app's public key/],
    ["a condition", { "POST /v1/token": said("unauthorized_client", "The given credential is rejected by the attribute condition.") }, /condition/],
    ["a wrong clock", { "POST /v1/token": said("invalid_grant", "ID Token issued at 1 is stale to sign-in.") }, /clock/],
    ["words nobody knows", { "POST /v1/token": said("invalid_request", "Something else.") }, /did not accept this sign-in/],
    ["the token service turned off", { "POST /v1/token": refused("SERVICE_DISABLED") }, /Security Token Service API is turned off/],
    ["the other service turned off", { [IMPERSONATE]: refused("SERVICE_DISABLED") }, /Credentials API is turned off/],
    ["a pool that may not use the account", { [IMPERSONATE]: refused("IAM_PERMISSION_DENIED") }, /may not act as this service account/],
    ["no such account", { [IMPERSONATE]: { status: 404 } }, /may not act as this service account/],
    ["a server error", { "POST /v1/token": { status: 503 } }, /\(503\)/],
  ])("explains %s", async (_, routes, title) => {
    expect((await failure(adapter({ ...signIn, ...routes }).gcp.verify(federated), secrets)).user.title).toMatch(title);
  });
});

it("lists every form of the key for redaction", () => {
  const secrets = adapter({}).gcp.secretsOf(credentials);
  expect(secrets).toEqual(expect.arrayContaining([credentials.serviceAccountJson, privateKey, KEY_LINE, JSON.stringify(privateKey).slice(1, -1)]));
  expect(secrets.every((s) => s.length >= 16)).toBe(true);
});
