import { describe, expect, it, vi } from "vitest";
import { USAGE } from "../../src/shared/contract";
import { LIBRARY } from "../../src/renderer/fake-api";
import { pickSize, suggest } from "../../src/shared/suggest";
import { createTargets } from "../../src/targets/index";
import { calls, context, deployed, failure, fakeFetch, inOwnZone, RECORD_CASES, settings, type Route } from "./helpers";

const SUBSCRIPTION = "aaaaaaaa-0000-4000-8000-000000000001";
const TENANT = "bbbbbbbb-0000-4000-8000-000000000002";
const CLIENT = "cccccccc-0000-4000-8000-000000000003";
const SECRET = "not~a.real-client-secret";
const ACCESS = "fake-access-token";
const SECRETS = [SECRET, ACCESS];
const credentials = { target: "azure", tenantId: ` ${TENANT.toUpperCase()}\n`, clientId: CLIENT, clientSecret: ` ${SECRET} `, subscriptionId: SUBSCRIPTION.toUpperCase() } as const;

const SUB = `GET /subscriptions/${SUBSCRIPTION}`;
const SIGN_IN = `POST /${TENANT}/oauth2/v2.0/token`;
const SKUS = `${SUB}/providers/Microsoft.Compute/skus`;
const USAGES = `${SUB}/providers/Microsoft.Compute/locations/eastus2/usages`;
const DATABASES = `${SUB}/providers/Microsoft.DBforPostgreSQL/locations/eastus2/capabilities`;
const ZONES = `${SUB}/providers/Microsoft.Network/dnsZones`;
const ZONE = `${SUB}/resourceGroups/dns-rg/providers/Microsoft.Network/dnsZones/example.com`;
const refused = (code: string, status = 403): Route => ({ status, body: { error: { code, message: `${code} ${ACCESS}` } } });
const signIn = (code: number): Route => ({ status: 401, body: { error: "invalid_client", error_description: `AADSTS${code}: Trace ID: x` } });

const adapter = (routes: Record<string, Route | ((url: URL) => Route)>) => {
  const fetchFn = fakeFetch({ [SIGN_IN]: { body: { access_token: ACCESS } }, ...routes });
  return { fetchFn, azure: createTargets({ fetchFn }).azure };
};
const sku = (name: string, cores: number, family: string, restricted?: string) =>
  ({ resourceType: "virtualMachines", name, family, capabilities: [{ name: "vCPUs", value: String(cores) }], restrictions: restricted ? [{ type: restricted }] : [] });
const capability = (...names: string[]) => ({ restricted: "Disabled", supportedServerEditions: [{ supportedServerSkus: names.map((name) => ({ name })) }] });
const limit = (value: string, currentValue: number, max: number) => ({ name: { value, localizedValue: value }, currentValue, limit: max });

describe("verify", () => {
  it("signs in and names the subscription, whatever is around the values", async () => {
    const { azure, fetchFn } = adapter({ [SUB]: { body: { displayName: "Example", state: "Enabled" } } });
    expect(await azure.verify(credentials)).toEqual({ accountId: SUBSCRIPTION, accountLabel: `Example (${SUBSCRIPTION})` });
    const [url, init] = fetchFn.mock.calls[0]!;
    expect(url).toBe(`https://login.microsoftonline.com/${TENANT}/oauth2/v2.0/token`);
    expect(Object.fromEntries(init!.body as URLSearchParams)).toMatchObject({ client_id: CLIENT, client_secret: SECRET, scope: "https://management.azure.com/.default" });
    expect(azure.env(credentials)).toEqual({ ARM_TENANT_ID: TENANT, ARM_CLIENT_ID: CLIENT, ARM_CLIENT_SECRET: SECRET, ARM_USE_CLI: "false" });
    expect(azure.secretsOf(credentials)).toEqual([SECRET]);
  });

  it.each([["tenantId", /directory/], ["clientId", /application/], ["subscriptionId", /subscription ID/]] as const)("sends nothing when %s is something else", async (key, title) => {
    const { azure, fetchFn } = adapter({});
    expect((await failure(azure.verify({ ...credentials, [key]: "../evil.example.com" }), SECRETS)).user.title).toMatch(title);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, Route>, RegExp]>([
    ["a wrong secret", { [SIGN_IN]: signIn(7000215) }, /this client secret/],
    ["an expired secret", { [SIGN_IN]: signIn(7000222) }, /expired/],
    ["an unknown app", { [SIGN_IN]: signIn(700016) }, /application \(client\) ID/],
    ["an unknown directory", { [SIGN_IN]: signIn(90002) }, /directory \(tenant\) ID/],
    ["another refusal", { [SIGN_IN]: signIn(53003) }, /did not accept/],
    ["a sign-in page that is down", { [SIGN_IN]: { status: 503 } }, /\(503\)/],
    ["no role in the subscription", { [SUB]: refused("AuthorizationFailed") }, /not allowed/],
    ["a subscription it can't see", { [SUB]: refused("SubscriptionNotFound", 404) }, /not allowed/],
    ["a subscription that is turned off", { [SUB]: { body: { state: "Disabled" } } }, /turned off/],
    ["a server error", { [SUB]: { status: 500 } }, /\(500\)/],
  ])("maps %s", async (_, routes, title) => {
    expect((await failure(adapter(routes).azure.verify(credentials), SECRETS)).user.title).toMatch(title);
  });

  it("maps a network failure", async () => {
    const fetchFn = vi.fn<typeof fetch>().mockRejectedValue(new Error(SECRET));
    expect((await failure(createTargets({ fetchFn }).azure.verify(credentials), SECRETS)).user.title).toMatch(/Could not reach/);
  });
});

const LOCATIONS: Route = {
  body: { value: [
    { name: "westeurope", displayName: "West Europe", metadata: { regionType: "Physical" } },
    { name: "europe", displayName: "Europe", metadata: { regionType: "Logical" } },
    { name: "eastus2", displayName: "East US 2", metadata: { regionType: "Physical" } },
  ] },
};
const ALL_SKUS = [
  sku("Standard_B2als_v2", 2, "standardBasv2Family"), sku("Standard_B2as_v2", 2, "standardBasv2Family"), sku("Standard_D2as_v5", 2, "standardDASv5Family"),
  sku("Standard_B4as_v2", 4, "standardBasv2Family"), sku("Standard_D4as_v5", 4, "standardDASv5Family"),
  sku("Standard_B8as_v2", 8, "standardBasv2Family"), sku("Standard_D8as_v5", 8, "standardDASv5Family"),
];
const zone = (group: string, name: string, zoneType = "Public") => ({ id: `/subscriptions/x/resourceGroups/${group}/providers/Microsoft.Network/dnszones/${name}`, name, properties: { zoneType } });

describe("options", () => {
  const ready = { [`${SUB}/locations`]: LOCATIONS, [SKUS]: { body: { value: ALL_SKUS } }, [DATABASES]: { body: { value: [capability("Standard_B1ms", "standard_b2s", "Standard_D2s_v3")] } }, [ZONES]: { body: { value: [] } } };

  it("offers real regions, what the subscription may use there, and public DNS zones", async () => {
    const { azure, fetchFn } = adapter({
      ...ready,
      [SKUS]: { body: { value: [...ALL_SKUS.slice(1), sku("Standard_B2als_v2", 2, "f", "Zone"), { ...sku("Standard_X", 2, "f"), resourceType: "disks" }] } },
      [ZONES]: { body: { value: [zone("b", "example.org"), zone("a", "example.com"), zone("a", "corp", "Private")] } },
    });
    const o = await azure.options(credentials, undefined);
    expect(o.regions.map((r) => r.value)).toEqual(["eastus2", "westeurope"]);
    expect(o.sizes).toHaveLength(7);
    expect(o.databases.map((d) => d.value)).toEqual(["B_Standard_B1ms", "B_Standard_B2s"]);
    expect(o.dnsZones).toEqual([{ value: "a/example.com", label: "example.com", detail: "a" }, { value: "b/example.org", label: "example.org", detail: "b" }]);
    expect(o).toMatchObject({ defaults: { region: "eastus2", zone: "", size: "Standard_B2als_v2" }, projects: null, notices: [] });
    const asked = fetchFn.mock.calls.map(([url]) => new URL(String(url)));
    expect(asked.find((u) => u.pathname.endsWith("/skus"))!.searchParams.get("$filter")).toBe("location eq 'eastus2'");
    expect(asked.slice(1).every((u) => u.searchParams.has("api-version"))).toBe(true);
    // One for each answer about the number of people.
    const usage = { agents: "none", loss: "bearable", files: "few", has: "none" } as const;
    expect(USAGE.people.map((people) => pickSize(o.sizes, suggest({ ...usage, people }, { memoryGb: 2, database: null, storage: null }, "azure"))))
      .toEqual(["Standard_B2als_v2", "Standard_B2als_v2", "Standard_B2als_v2", "Standard_B4as_v2", "Standard_D4as_v5", "Standard_D8as_v5"]);
  });

  it("leaves out a size that the subscription may not use", async () => {
    const without = await adapter({ ...ready, [SKUS]: { body: { value: [sku("Standard_B2als_v2", 2, "f", "Location"), ALL_SKUS[1]] } } }).azure.options(credentials, "eastus2");
    expect(without.sizes.map((s) => s.value)).toEqual(["Standard_B2as_v2"]);
    expect(without.defaults.size).toBe("Standard_B2as_v2");
  });

  it("offers a size like it where the first choice is closed, unless its disks are attached another way", async () => {
    const controller = (name: string, ways: string) => ({ ...sku(name, 2, "f"), capabilities: [{ name: "DiskControllerTypes", value: ways }] });
    const sizes = async (...value: object[]) => (await adapter({ ...ready, [SKUS]: { body: { value } } }).azure.options(credentials, "eastus2")).sizes.map((s) => s.label);
    expect(await sizes(sku("Standard_B2ls_v2", 2, "f"), controller("Standard_D2as_v6", "SCSI, NVMe"), controller("Standard_D4as_v6", "NVMe"), sku("Standard_D8as_v7", 8, "f")))
      .toEqual(["Small (B2ls v2)", "Steady (D2as v6)"]);
  });

  describe("in a region that is closed to the subscription", () => {
    const closed = ALL_SKUS.map((s) => ({ ...s, restrictions: [{ type: "Location", reasonCode: "NotAvailableForSubscription" }] }));
    const openIn = (...open: string[]) => adapter({
      ...ready, [SKUS]: (url) => ({ body: { value: open.some((r) => url.searchParams.get("$filter")!.includes(`'${r}'`)) ? ALL_SKUS : closed } }),
    });

    it("says which ones work", async () => {
      const o = await openIn("westeurope").azure.options(credentials, "eastus2");
      expect([o.sizes, o.defaults]).toEqual([[], { region: "eastus2", zone: "", size: "" }]);
      expect(o.notices).toEqual([expect.stringMatching(/in East US 2\. These work: West Europe\.$/)]);
    });

    it("starts with one that works when nobody has chosen yet", async () => {
      const o = await openIn("westeurope").azure.options(credentials, undefined);
      expect([o.sizes.length, o.defaults.region, o.notices]).toEqual([7, "westeurope", []]);
    });

    it("says what to do when none works", async () => {
      expect((await openIn().azure.options(credentials, undefined)).notices).toEqual([expect.stringContaining("support request")]);
      const trial = adapter({ ...ready, [SKUS]: { body: { value: closed } }, [SUB]: { body: { subscriptionPolicies: { quotaId: "FreeTrial_2014-09-01" } } } });
      expect((await trial.azure.options(credentials, undefined)).notices).toEqual([expect.stringMatching(/free trial.*Upgrade subscription/)]);
    });
  });

  it("does not take an empty list for an answer while the service is turned off", async () => {
    const o = await adapter({ ...ready, [SKUS]: { body: { value: [] } }, [`${SUB}/providers/Microsoft.Compute`]: { body: { registrationState: "NotRegistered" } } }).azure.options(credentials, "eastus2");
    expect([o.sizes.length, o.notices]).toEqual([7, []]);
  });

  it("offers everything to a new subscription, where the services are still turned off", async () => {
    const off = refused("MissingSubscriptionRegistration", 409);
    const o = await adapter({ [`${SUB}/locations`]: LOCATIONS, [SKUS]: off, [DATABASES]: off, [ZONES]: off }).azure.options(credentials, undefined);
    expect([o.sizes.length, o.databases.length, o.dnsZones, o.notices]).toEqual([7, 4, [], []]);
  });

  it("knows a service that is turned off by asking for it, because Azure DNS says that the subscription does not exist", async () => {
    const missing: Route = { status: 400, body: { code: "BadRequest", message: `The specified subscription ${SUBSCRIPTION} does not exist` } };
    const network = (registrationState: string) => ({ ...ready, [ZONES]: missing, [`${SUB}/providers/Microsoft.Network`]: { body: { registrationState } } });
    expect(await adapter(network("NotRegistered")).azure.options(credentials, undefined)).toMatchObject({ dnsZones: [], dnsNotice: null });
    expect((await adapter(network("Registered")).azure.options(credentials, undefined)).dnsNotice).not.toBeNull();
  });

  it("goes on without DNS zones and databases when it can't list them", async () => {
    const o = await adapter({ ...ready, [ZONES]: refused("AuthorizationFailed"), [DATABASES]: refused("AuthorizationFailed") }).azure.options(credentials, undefined);
    expect([o.dnsZones, o.databases, o.notices]).toEqual([[], [], []]);
    expect(o.dnsNotice).toContain("only if your domain is managed at Azure");
  });

  it("follows the next page, but takes the token to no other address", async () => {
    const pages = (next: string) => adapter({
      ...ready, [SKUS]: (url) => (url.searchParams.get("page") === "2" ? { body: { value: [ALL_SKUS[1]] } } : { body: { value: [ALL_SKUS[0]], nextLink: next } }),
    });
    const good = pages(`https://management.azure.com/subscriptions/${SUBSCRIPTION}/providers/Microsoft.Compute/skus?page=2`);
    expect((await good.azure.options(credentials, undefined)).sizes).toHaveLength(2);
    const evil = pages("https://management.azure.com.evil.example.com/skus?page=2");
    expect((await evil.azure.options(credentials, undefined)).sizes).toHaveLength(1);
    expect(evil.fetchFn.mock.calls.map(([url]) => new URL(String(url)).host)).not.toContain("management.azure.com.evil.example.com");
  });
});

describe("prepare", () => {
  const ready: Record<string, Route> = {
    [SKUS]: { body: { value: ALL_SKUS } }, [USAGES]: { body: { value: [limit("cores", 2, 10), limit("standardBasv2Family", 2, 10)] } },
    [DATABASES]: { body: { value: [capability("Standard_B1ms")] } }, [ZONE]: { body: { name: "example.com" } },
  };
  const AZURE = { region: "eastus2", size: "Standard_B2als_v2" };
  const ctx = (over = {}, record = {}) => context("azure", credentials, { product: LIBRARY.id, definition: LIBRARY, settings: settings({ ...AZURE, ...over }), ...record });
  const managed = { database: { kind: "managed", size: "B_Standard_B1ms" } } as const;

  it("passes on a clean subscription and changes nothing in it", async () => {
    const { azure, fetchFn } = adapter(ready);
    expect(await azure.prepare(ctx({ dnsZone: "dns-rg/example.com", ...managed }))).toEqual({});
    expect(calls(fetchFn, "POST")).toEqual([`/${TENANT}/oauth2/v2.0/token`]);
  });

  it("passes on a new subscription, where the services are still turned off", async () => {
    const off = refused("MissingSubscriptionRegistration", 409);
    expect(await adapter({ [SKUS]: off, [USAGES]: off, [DATABASES]: off }).azure.prepare(ctx(managed))).toEqual({});
  });

  it.each<[string, Record<string, Route>, object, RegExp]>([
    ["a resource group of that name", { [`${SUB}/resourceGroups/draftmesh`]: {} }, {}, /resource group named "draftmesh"/],
    ["a size the subscription may not use", { [SKUS]: { body: { value: [sku("Standard_B2als_v2", 2, "f", "Location")] } } }, {}, /does not offer the size/],
    ["too few processors in all", { [USAGES]: { body: { value: [limit("cores", 3, 4)] } } }, {}, /enough processors/],
    ["too few of this kind", { [USAGES]: { body: { value: [limit("cores", 0, 10), limit("StandardBasv2Family", 0, 0)] } } }, {}, /enough processors/],
    ["too few for the data server too", { [USAGES]: { body: { value: [limit("cores", 0, 3)] } } }, { database: { kind: "machine", engine: "postgres", size: "Standard_B2as_v2", diskGb: 20 } }, /enough processors/],
    ["a database the region lacks", { [DATABASES]: { body: { value: [{ ...capability("Standard_B1ms"), restricted: "Enabled" }] } } }, managed, /does not offer this database/],
    ["a deleted zone", { [ZONE]: { status: 404 } }, { dnsZone: "dns-rg/example.com" }, /no longer exists/],
    ["an existing record", { [`${ZONE}/A/docs`]: {} }, { dnsZone: "dns-rg/example.com" }, /already a DNS record/],
  ])("stops at %s", async (_, routes, over, title) => {
    expect((await failure(adapter({ ...ready, ...routes }).azure.prepare(ctx(over)), SECRETS)).user.title).toMatch(title);
  });

  it("does not stop a running deployment at its own resource group, or at limits that it counts in already", async () => {
    const full = { ...ready, [`${SUB}/resourceGroups/draftmesh`]: {}, [USAGES]: { body: { value: [limit("cores", 4, 4)] } } };
    expect(await adapter(full).azure.prepare(ctx({}, deployed()))).toEqual({});
  });

  it.each(RECORD_CASES)("an existing record, with %s", async (_, over, stops) => {
    const { azure } = adapter({ ...ready, [`${ZONE}/CNAME/docs`]: {} });
    const run = azure.prepare(ctx({ dnsZone: "dns-rg/example.com" }, { ...over, ...inOwnZone(over, "dns-rg/example.com") }));
    if (stops) expect((await failure(run, SECRETS)).user.title).toContain("already a DNS record");
    else await expect(run).resolves.toEqual({});
  });
});

describe("validate", () => {
  const { azure } = createTargets({});
  const check = (over = {}) => azure.validate(settings({ region: "eastus2", size: "Standard_B2als_v2", ...over }));

  it("takes Azure's own sizes, and a zone with its resource group", () => {
    expect(check()).toEqual({});
    expect(check({ dnsZone: "My_Group(1)/example.com" })).toEqual({});
    for (const dnsZone of ["example.com", "a/b/example.com", "../example.com/x", "dns/example.org"]) expect(Object.keys(check({ dnsZone }))).toEqual(["dnsZone"]);
    for (const size of ["", "../x", "a b", "$(x)"]) expect(Object.keys(check({ size }))).toEqual(["size"]);
  });

  it("refuses words that Azure keeps for itself, only where they matter", () => {
    const database = { kind: "managed", size: "B_Standard_B1ms" } as const;
    for (const name of ["my-microsoft-docs", "windowsdocs", "login-docs", "docs-azure"]) {
      expect(check({ name })).toEqual({});
      expect(Object.keys(check({ name, database }))).toEqual(["name"]);
    }
    expect(check({ name: "backoffice", database })).toEqual({});
  });
});

it("gives Terraform the zone and its resource group apart", () => {
  const ctx = context("azure", credentials, { settings: settings({ dnsZone: "dns-rg/example.com", size: "Standard_B2als_v2" }) });
  expect(createTargets({}).azure.vars(ctx, {})).toMatchObject({ subscription_id: SUBSCRIPTION, dns_zone_name: "example.com", dns_zone_resource_group: "dns-rg", size: "Standard_B2als_v2" });
});
