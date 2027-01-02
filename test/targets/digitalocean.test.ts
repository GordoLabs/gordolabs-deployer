import { describe, expect, it, vi } from "vitest";
import { createTargets } from "../../src/targets/index";
import { keyFingerprint } from "../../src/targets/digitalocean";
import { calls, context, deployed, failure, fakeFetch, inOwnZone, keyPair, RECORD_CASES, settings } from "./helpers";

const TOKEN = ["dop", "v1", "not-a-real-token"].join("_");
const credentials = { target: "digitalocean", token: `${TOKEN}\n` } as const;
const FP = keyFingerprint(keyPair.publicKey);
const KEY = `GET /v2/account/keys/${FP}`;

const adapter = (fetchFn: typeof fetch) => createTargets({ fetchFn }).digitalocean;
const EMPTY = {
  "GET /v2/droplets": { body: { droplets: [] } },
  "GET /v2/volumes": { body: { volumes: [] } },
  "GET /v2/firewalls": { body: { firewalls: [] } },
};
const size = (slug: string, memory: number, over = {}) => ({
  slug, memory, vcpus: 2, price_monthly: memory / 200, regions: ["nyc3", "sfo3"], available: true, description: "Basic", ...over,
});

describe("verify", () => {
  it("names the account and sends the trimmed token", async () => {
    const fetchFn = fakeFetch({ "GET /v2/account": { body: { account: { uuid: "a1", email: "pat@example.com", team: { uuid: "t1", name: "Docs" } } } } });
    expect(await adapter(fetchFn).verify(credentials)).toEqual({ accountId: "team:t1", accountLabel: "pat@example.com (Docs)" });
    expect(new Headers(fetchFn.mock.calls[0]![1]!.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
  });

  it("tells accounts apart by the team, or by the account without one", async () => {
    const as = (account: object) => adapter(fakeFetch({ "GET /v2/account": { body: { account } } })).verify(credentials);
    const team = { uuid: "t1", name: "Docs" };
    expect((await as({ uuid: "a2", email: "sam@example.com", team })).accountId).toBe("team:t1");
    expect(await as({ uuid: "a1", email: "pat@example.com" })).toEqual({ accountId: "account:a1", accountLabel: "pat@example.com" });
    await failure(as({ email: "pat@example.com" }), [TOKEN]);
  });

  it.each([[401, /did not accept/], [403, /not allowed/], [429, /too many/], [500, /\(500\)/]])("maps %i", async (status, title) => {
    const fetchFn = fakeFetch({ "GET /v2/account": { status, body: { message: `bad ${TOKEN}` } } });
    expect((await failure(adapter(fetchFn).verify(credentials), [TOKEN])).user.title).toMatch(title);
  });

  it("maps a network failure without quoting it, and a token no header can carry", async () => {
    const broken = vi.fn<typeof fetch>(async () => {
      throw new TypeError(`Bearer ${TOKEN}`);
    });
    expect((await failure(adapter(broken).verify(credentials), [TOKEN])).user.title).toMatch(/Could not reach/);
    const pasted = await failure(adapter(broken).verify({ target: "digitalocean", token: `${TOKEN} \u2026` }), [TOKEN]);
    expect(pasted.user.title).toMatch(/did not accept/);
  });
});

describe("options", () => {
  const routes = {
    "GET /v2/regions": {
      body: {
        regions: [
          { slug: "nyc3", name: "New York 3", available: true, features: ["storage"] },
          { slug: "sfo3", name: "San Francisco 3", available: true, features: ["storage"] },
          { slug: "nyc1", name: "New York 1", available: true, features: ["ipv6"] },
          { slug: "ams2", name: "Amsterdam 2", available: false, features: ["storage"] },
          { slug: "tor1", name: "Toronto 1", available: true, features: ["storage"] },
        ],
      },
    },
    "GET /v2/sizes": (url: URL) =>
      url.searchParams.get("page") === "1"
        ? {
            body: {
              sizes: [size("s-1vcpu-2gb", 2048), size("s-4vcpu-8gb", 8192), size("gpu-h100", 8192), size("s-16vcpu-64gb", 65536)],
              links: { pages: { next: "https://elsewhere.example.com/v2/sizes?page=2" } },
            },
          }
        : { body: { sizes: [size("s-2vcpu-4gb", 4096), size("s-2vcpu-4gb-amd", 4096, { regions: ["sfo3"] }), size("s-off", 4096, { available: false })], links: {} } },
    "GET /v2/domains": { body: { domains: [{ name: "example.org" }, { name: "example.com" }] } },
    "GET /v2/projects": { body: { projects: [{ id: "p2", name: "first-project", is_default: true }, { id: "p1", name: "Docs", is_default: false }] } },
  };

  it("offers regions with volumes and sizes that can build the image, across pages", async () => {
    const fetchFn = fakeFetch(routes);
    const o = await adapter(fetchFn).options(credentials, undefined);
    expect(o.regions.map((r) => r.value)).toEqual(["nyc3", "sfo3"]);
    expect(o.sizes.map((s) => s.value)).toEqual(["s-1vcpu-2gb", "s-2vcpu-4gb", "s-4vcpu-8gb"]);
    expect(o.sizes[1]).toMatchObject({ detail: "2 vCPU, 4 GB memory", monthlyUsd: 20.48, memoryMb: 4096 });
    expect(o.dnsZones.map((z) => z.value)).toEqual(["example.com", "example.org"]);
    expect(o.defaults).toEqual({ region: "nyc3", zone: "", size: "s-2vcpu-4gb" });
    expect(o.projects).toEqual({ choices: [{ value: "p1", label: "Docs" }, { value: "p2", label: "first-project" }], usual: { value: "p2", label: "first-project" } });
    expect(o.notices).toEqual([]);
    for (const [url] of fetchFn.mock.calls) expect(new URL(String(url)).host).toBe("api.digitalocean.com");
    expect((await adapter(fetchFn).options(credentials, "sfo3")).sizes.map((s) => s.value)).toContain("s-2vcpu-4gb-amd");
  });

  it("goes on without the domains when the token may not list them", async () => {
    const o = await adapter(fakeFetch({ ...routes, "GET /v2/domains": { status: 403 } })).options(credentials, "nyc3");
    expect(o.dnsZones).toEqual([]);
    expect(o.dnsNotice).toContain("only if your domain is managed at");
  });

  it("offers no projects when the token may not list them", async () => {
    const o = await adapter(fakeFetch({ ...routes, "GET /v2/projects": { status: 403 } })).options(credentials, "nyc3");
    expect(o.projects).toEqual({ choices: [], usual: null, problem: { title: expect.stringContaining("not allowed to manage projects"), hint: expect.stringContaining("everything under project") } });
    expect(o.notices).toEqual([]);
  });
});

describe("a data server", () => {
  it("does not take over a server that has its name", async () => {
    const ctx = context("digitalocean", credentials, { settings: settings({ database: { kind: "machine", engine: "postgres", size: "s-2vcpu-4gb", diskGb: 20 } }) });
    const fetchFn = fakeFetch({ "GET /v2/firewalls": { body: {} }, "GET /v2/volumes": { body: {} }, "GET /v2/droplets": { body: { droplets: [{ id: 7, name: "draftmesh-db" }] } } });
    expect((await failure(adapter(fetchFn).prepare(ctx), [TOKEN])).user.title).toContain('a server named "draftmesh-db"');
  });
});

describe("a managed database", () => {
  const offer = { body: { options: { pg: { regions: ["nyc3"], layouts: [{ num_nodes: 1, sizes: ["db-s-1vcpu-1gb", "db-s-2vcpu-4gb", "db-other"] }, { num_nodes: 2, sizes: ["db-s-1vcpu-2gb"] }] } } } };
  const ctx = (over = {}, size = "db-s-1vcpu-1gb") => context("digitalocean", credentials, { ...over, settings: settings({ database: { kind: "managed", size } }) });
  const routes = {
    "GET /v2/databases/options": offer, "GET /v2/databases": { body: { databases: [] } }, "GET /v2/droplets": { body: {} }, "GET /v2/volumes": { body: {} }, "GET /v2/firewalls": { body: {} },
    [`GET /v2/account/keys/${keyFingerprint(keyPair.publicKey)}`]: {},
  };

  it("is offered in the sizes that the region has", async () => {
    const regions = { body: { regions: ["nyc3", "sfo3"].map((slug) => ({ slug, name: slug, available: true, features: ["storage"] })) } };
    const fetchFn = fakeFetch({ "GET /v2/regions": regions, "GET /v2/sizes": { body: { sizes: [size("s-2vcpu-4gb", 4096)] } }, "GET /v2/databases/options": offer });
    const sizes = async (region: string) => (await adapter(fetchFn).options(credentials, region)).databases.map((s) => s.value);
    expect(await sizes("nyc3")).toEqual(["db-s-1vcpu-1gb", "db-s-2vcpu-4gb"]);
    expect(await sizes("sfo3")).toEqual([]);
  });

  it("needs a size the region has, and a name that is free", async () => {
    await adapter(fakeFetch(routes)).prepare(ctx());
    expect((await failure(adapter(fakeFetch(routes)).prepare(ctx({}, "db-s-1vcpu-2gb")), [TOKEN])).user.title).toContain("does not offer this database");
    const taken = fakeFetch({ ...routes, "GET /v2/databases": { body: { databases: [{ id: "x", name: "draftmesh-db" }] } } });
    expect((await failure(adapter(taken).prepare(ctx()), [TOKEN])).user.title).toContain('a database named "draftmesh-db"');
    // The one from a deployment that stopped half-way is its own.
    await adapter(taken).prepare(ctx({ hasResources: true }));
  });
});

describe("projects", () => {
  const DOCS = { id: "p1", name: "Docs", is_default: false };
  const own = {
    "GET /v2/droplets": { body: { droplets: [{ id: 7, name: "draftmesh", region: { slug: "nyc3" } }, { id: 8, name: "draftmesh", region: { slug: "sfo3" } }] } },
    "GET /v2/volumes": { body: { volumes: [{ id: "v1", name: "draftmesh-data", region: { slug: "nyc3" } }] } },
    "GET /v2/projects": { body: { projects: [DOCS] } },
    "GET /v2/projects/p1": { body: { project: DOCS } },
  };
  const URNS = ["do:droplet:7", "do:volume:v1", "do:floatingip:203.0.113.5"];
  const chosen = (id: string, name: string, over = {}) => context("digitalocean", credentials, { ...over, settings: settings({ project: { id, name } }) });
  const sent = (fetchFn: ReturnType<typeof fakeFetch>) =>
    fetchFn.mock.calls.filter(([, init]) => init?.method === "POST").map(([url, init]) => [new URL(String(url)).pathname, JSON.parse(String(init!.body))]);

  it("plans to create one, to use one of that name, or to move the server, and changes nothing", async () => {
    const there = (urns: string[]) => fakeFetch({ ...own, "GET /v2/projects/p1/resources": { body: { resources: urns.map((urn) => ({ urn })) } } });
    const plan = (fetchFn: typeof fetch, ctx: ReturnType<typeof chosen>) => adapter(fetchFn).planProject!(ctx);
    const fetchFn = there([]);
    expect(await plan(fetchFn, chosen("", "Wiki"))).toEqual({ name: "Wiki", create: true });
    expect(await plan(fetchFn, chosen("", "Docs"))).toEqual({ name: "Docs", create: false });
    expect(await plan(fetchFn, chosen("p1", "Old name", deployed()))).toEqual({ name: "Docs", create: false });
    expect(calls(fetchFn, "POST")).toEqual([]);
    expect(await plan(there(URNS), chosen("p1", "Docs", deployed()))).toBeNull();
    expect(await plan(there(URNS.slice(0, 1)), chosen("p1", "Docs", deployed()))).toEqual({ name: "Docs", create: false });
    expect(await plan(there([]), context("digitalocean", credentials))).toBeNull();
  });

  it("says when the chosen project is gone, or the token may not see it", async () => {
    expect((await failure(adapter(fakeFetch({})).planProject!(chosen("p9", "Docs")), [TOKEN])).user.title).toContain("Docs no longer exists");
    const refused = fakeFetch({ "GET /v2/projects/p1": { status: 403 } });
    expect((await failure(adapter(refused).planProject!(chosen("p1", "Docs")), [TOKEN])).user.title).toContain("not allowed to manage projects");
  });

  it("moves the server, its disk and its address, and creates the project only when there is none", async () => {
    const routes = { ...own, "POST /v2/projects/p1/resources": { body: { resources: URNS.map((urn) => ({ urn, status: "assigned" })) } } };
    const known = fakeFetch(routes);
    expect(await adapter(known).placeInProject!(chosen("", "Docs", deployed()))).toEqual({ id: "p1", name: "Docs" });
    expect(sent(known)).toEqual([["/v2/projects/p1/resources", { resources: URNS }]]);

    const fresh = fakeFetch({ ...routes, "GET /v2/projects": { body: { projects: [] } }, "POST /v2/projects": { status: 201, body: { project: DOCS } } });
    expect(await adapter(fresh).placeInProject!(chosen("", "Docs", deployed()))).toEqual({ id: "p1", name: "Docs" });
    expect(sent(fresh)[0]).toEqual(["/v2/projects", expect.objectContaining({ name: "Docs", purpose: "Web Application" })]);
    expect(sent(fresh)[1]).toEqual(["/v2/projects/p1/resources", { resources: URNS }]);
  });

  it("moves a database it made as well", async () => {
    const ctx = context("digitalocean", credentials, { ...deployed(), settings: settings({ project: { id: "p1", name: "Docs" }, database: { kind: "managed", size: "db-s-1vcpu-1gb" } }) });
    const fetchFn = fakeFetch({
      ...own, "GET /v2/databases": { body: { databases: [{ id: "db1", name: "draftmesh-db" }, { id: "db2", name: "other" }] } },
      "POST /v2/projects/p1/resources": { body: { resources: [] } },
    });
    await adapter(fetchFn).placeInProject!(ctx);
    expect(sent(fetchFn)[0]![1].resources).toEqual([...URNS.slice(0, 2), "do:dbaas:db1", URNS[2]]);
  });

  it("moves a data server and its disk as well", async () => {
    const ctx = context("digitalocean", credentials, { ...deployed(), settings: settings({ project: { id: "p1", name: "Docs" }, database: { kind: "machine", engine: "postgres", size: "s-2vcpu-4gb", diskGb: 20 } }) });
    const at = { region: { slug: "nyc3" } };
    const fetchFn = fakeFetch({
      ...own,
      "GET /v2/droplets": { body: { droplets: [{ id: 7, name: "draftmesh-db", ...at }] } }, "GET /v2/volumes": { body: { volumes: [{ id: "v7", name: "draftmesh-db-data", ...at }] } },
      "POST /v2/projects/p1/resources": { body: { resources: [] } },
    });
    await adapter(fetchFn).placeInProject!(ctx);
    expect(sent(fetchFn)[0]![1].resources).toEqual(expect.arrayContaining(["do:droplet:7", "do:volume:v7"]));
  });

  it("reports parts that DigitalOcean did not move", async () => {
    const partly = fakeFetch({ ...own, "POST /v2/projects/p1/resources": { body: { resources: [{ urn: URNS[0], status: "ok" }, { urn: URNS[1], status: "service_down" }] } } });
    expect((await failure(adapter(partly).placeInProject!(chosen("p1", "Docs", deployed())), [TOKEN])).user.detail).toBe("do:volume:v1: service_down");
  });
});

describe("prepare and cleanup", () => {
  it("registers the key once, and gives the same answer every time", async () => {
    const fetchFn = fakeFetch({ ...EMPTY, "POST /v2/account/keys": { status: 201 } });
    const fresh = context("digitalocean", credentials);
    expect(await adapter(fetchFn).prepare(fresh)).toEqual({ ssh_key_fingerprints: [FP] });
    expect(calls(fetchFn, "POST")).toEqual(["/v2/account/keys"]);

    const known = fakeFetch({ ...EMPTY, [KEY]: {} });
    expect(await adapter(known).prepare(fresh)).toEqual({ ssh_key_fingerprints: [FP] });
    expect(calls(known, "POST")).toEqual([]);
  });

  it("takes a 422 for a key that is there after all, and reports any other", async () => {
    let looks = 0;
    const raced = fakeFetch({ ...EMPTY, "POST /v2/account/keys": { status: 422 }, [KEY]: () => ({ status: looks++ === 0 ? 404 : 200 }) });
    expect(await adapter(raced).prepare(context("digitalocean", credentials))).toEqual({ ssh_key_fingerprints: [FP] });
    const refused = fakeFetch({ ...EMPTY, "POST /v2/account/keys": { status: 422 } });
    await failure(adapter(refused).prepare(context("digitalocean", credentials)), [TOKEN]);
  });

  it.each([
    ["server", { "GET /v2/droplets": { body: { droplets: [{ name: "draftmesh" }] } } }],
    ["disk", { "GET /v2/volumes": { body: { volumes: [{ name: "draftmesh-data" }] } } }],
    ["firewall", { "GET /v2/firewalls": { body: { firewalls: [{ name: "draftmesh" }] } } }],
  ])("stops before registering anything when a %s has the name", async (kind, taken) => {
    const fetchFn = fakeFetch({ ...EMPTY, ...taken, "POST /v2/account/keys": { status: 201 } });
    expect((await failure(adapter(fetchFn).prepare(context("digitalocean", credentials)), [TOKEN])).user.title).toContain(`${kind} named`);
    expect(calls(fetchFn, "POST")).toEqual([]);
    // Its own resources carry the name once something was applied.
    for (const over of [{ applied: true }, { hasResources: true }]) {
      await expect(adapter(fetchFn).prepare(context("digitalocean", credentials, over))).resolves.toBeDefined();
    }
  });

  it("stops at an existing DNS record for the domain, but not at a TXT record", async () => {
    const record = (type: string) => fakeFetch({ ...EMPTY, [KEY]: {}, "GET /v2/domains/example.com/records": { body: { domain_records: [{ type }] } } });
    const ctx = context("digitalocean", credentials, { settings: settings({ dnsZone: "example.com" }) });
    expect((await failure(adapter(record("A")).prepare(ctx), [TOKEN])).user.title).toContain("docs.example.com");
    await expect(adapter(record("TXT")).prepare(ctx)).resolves.toBeDefined();
  });

  it.each(RECORD_CASES)("an existing DNS record, with %s", async (_, over, refused) => {
    const fetchFn = fakeFetch({ ...EMPTY, [KEY]: {}, "GET /v2/domains/example.com/records": { body: { domain_records: [{ type: "A", data: "203.0.113.5" }] } } });
    const run = adapter(fetchFn).prepare(
      context("digitalocean", credentials, { ...over, settings: settings({ dnsZone: "example.com" }), ...inOwnZone(over, "example.com") }),
    );
    if (refused) expect((await failure(run, [TOKEN])).user.title).toContain("already a DNS record");
    else await expect(run).resolves.toBeDefined();
  });

  describe("a new size for a server that exists", () => {
    const droplet = { name: "draftmesh", region: { slug: "nyc3" }, size_slug: "s-2vcpu-4gb", disk: 80 };
    const prepare = (wanted: string, over = deployed(), droplets: object[] = [droplet]) => {
      const fetchFn = fakeFetch({
        ...EMPTY,
        "GET /v2/droplets": { body: { droplets } },
        "GET /v2/sizes": {
          body: { sizes: [size("s-2vcpu-4gb", 4096, { disk: 80 }), size("g-2vcpu-8gb", 8192, { disk: 25 }), size("s-4vcpu-8gb", 8192, { disk: 160 })] },
        },
        "POST /v2/account/keys": { status: 201 },
      });
      return { fetchFn, run: adapter(fetchFn).prepare(context("digitalocean", credentials, { ...over, settings: settings({ size: wanted }) })) };
    };

    it("is refused before anything changes when its disk is smaller, with sizes that fit", async () => {
      for (const over of [deployed(), { hasResources: true }]) {
        const { fetchFn, run } = prepare("g-2vcpu-8gb", over);
        const { user } = await failure(run, [TOKEN]);
        expect(user.title).toContain("g-2vcpu-8gb");
        expect(user.hint).toContain("such as s-2vcpu-4gb, s-4vcpu-8gb.");
        expect(calls(fetchFn, "POST")).toEqual([]);
      }
    });

    it("is fine with an equal or bigger disk, or when that server is gone", async () => {
      await expect(prepare("s-4vcpu-8gb").run).resolves.toBeDefined();
      await expect(prepare("s-2vcpu-4gb").run).resolves.toBeDefined();
      await expect(prepare("g-2vcpu-8gb", deployed(), []).run).resolves.toBeDefined();
    });
  });

  it("deletes the key afterwards, and never fails over it", async () => {
    const fetchFn = fakeFetch({ [`DELETE /v2/account/keys/${FP}`]: { status: 204 } });
    await adapter(fetchFn).cleanup(context("digitalocean", credentials));
    expect(calls(fetchFn, "DELETE")).toEqual([`/v2/account/keys/${FP}`]);
    await adapter(vi.fn<typeof fetch>().mockRejectedValue(new Error("offline"))).cleanup(context("digitalocean", credentials));
  });
});
