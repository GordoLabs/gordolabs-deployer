import { createHash } from "node:crypto";
import type { Choice, DeploymentSettings, ProjectSettings, UserError } from "../shared/contract";
import { DeployError, type PowerContext, type DeploymentRecord, type TargetAdapter } from "../shared/internal";
import { BOOT_LINES } from "../ssh/boot-log";
import {
  ADDRESS_RECORDS, MIN_MEMORY_MB, cloudVars, credentialsFor, fail, isFresh, machinesOf, mustCheckRecord, nameTaken, noSuitableRegion, recordTaken,
  requestJson, sshAt, unnamedAccount, type Reply,
} from "./common";
import { addressesOf, reach } from "./power";
import { projectError, validateCloud, zoneNameError } from "./validate";

const API = "https://api.digitalocean.com/v2";
const VENDOR = "DigitalOcean";
const MAX_MEMORY_MB = 32768;
const DEFAULT_REGION = "nyc3";
const DEFAULT_SIZE = "s-2vcpu-4gb";

interface Region { slug: string; name: string; available: boolean; features: string[] }
interface Size {
  slug: string; description?: string; memory: number; vcpus: number; price_monthly: number; regions: string[]; available: boolean;
  /** Of the system disk, in GB. */
  disk: number;
}
interface Droplet { id: number; name: string; region: { slug: string }; size_slug: string; disk: number }

interface Cluster { id: string; name: string }
/** Of /databases/options, for PostgreSQL. */
interface DatabaseOffer { regions?: string[]; layouts?: { num_nodes: number; sizes: string[] }[] }

/** For a single node. The API lists many more, under these names and without a description. */
const DATABASE_SIZES: Choice[] = [
  { value: "db-s-1vcpu-1gb", label: "Small (db-s-1vcpu-1gb)", detail: "1 vCPU, 1 GB memory", memoryMb: 1024 },
  { value: "db-s-1vcpu-2gb", label: "Medium (db-s-1vcpu-2gb)", detail: "1 vCPU, 2 GB memory", memoryMb: 2048 },
  { value: "db-s-2vcpu-4gb", label: "Large (db-s-2vcpu-4gb)", detail: "2 vCPU, 4 GB memory", memoryMb: 4096 },
  { value: "db-s-4vcpu-8gb", label: "Larger (db-s-4vcpu-8gb)", detail: "4 vCPU, 8 GB memory", memoryMb: 8192 },
  { value: "db-s-6vcpu-16gb", label: "Largest (db-s-6vcpu-16gb)", detail: "6 vCPU, 16 GB memory", memoryMb: 16384 },
];
/** As in terraform/digitalocean. */
const clusterOf = ({ name }: DeploymentSettings): string => `${name}-db`;
const databasesIn = ({ regions = [], layouts = [] }: DatabaseOffer, region: string): Choice[] => {
  const sizes = layouts.find((l) => l.num_nodes === 1)?.sizes ?? [];
  return regions.includes(region) ? DATABASE_SIZES.filter((s) => sizes.includes(s.value)) : [];
};

interface Volume { id: string; name: string; region: { slug: string } }
interface Project { id: string; name: string; is_default: boolean }

const usable = (s: Size): boolean =>
  s.available && /^(s|g)-/.test(s.slug) && s.memory >= MIN_MEMORY_MB && s.memory <= MAX_MEMORY_MB;
const byPrice = (a: Size, b: Size): number => a.price_monthly - b.price_monthly || a.slug.localeCompare(b.slug);

/** The MD5 fingerprint DigitalOcean names a key by. The same value every time, so the Droplet is never replaced over it. */
export function keyFingerprint(publicKey: string): string {
  const blob = Buffer.from(publicKey.trim().split(/\s+/)[1] ?? "", "base64");
  return createHash("md5").update(blob).digest("hex").match(/../g)!.join(":");
}

function errorFor({ status, body }: Reply, token: string): DeployError {
  if (status === 401) {
    return fail("DigitalOcean did not accept this access token.", "Create a new token with full access in DigitalOcean, and paste all of it here.");
  }
  if (status === 403) {
    return fail("This DigitalOcean token is not allowed to do what a deployment needs.", "Create a new token and choose full access, then connect again.");
  }
  if (status === 429) return fail("DigitalOcean is receiving too many requests from this account.", "Wait a few minutes, then try again.");
  const message = typeof body?.message === "string" ? body.message.replaceAll(token, "[hidden]").slice(0, 300) : undefined;
  return fail(`DigitalOcean answered with an error (${status}).`, "Wait a minute, then try again.", message);
}

function client(fetchFn: typeof fetch, rawToken: string) {
  const token = rawToken.trim();
  const call = async (path: string, method = "GET", body?: unknown): Promise<Reply> => {
    // A character no header can carry would otherwise look like a network failure.
    if (!/^[\x21-\x7e]+$/.test(token)) throw errorFor({ status: 401, body: null }, token);
    return requestJson(fetchFn, VENDOR, API + path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  };
  const ok = async (path: string, method?: string, body?: unknown) => {
    const reply = await call(path, method, body);
    if (reply.status >= 300) throw (path.startsWith("/projects") ? projectRefused(reply) : null) ?? errorFor(reply, token);
    return reply.body;
  };
  return {
    call,
    ok,
    error: (reply: Reply) => errorFor(reply, token),
    /** Every page. The next link is only a flag: the token goes to no address but ours. */
    async all<T>(path: string, key: string): Promise<T[]> {
      const items: T[] = [];
      for (let page = 1; page <= 50; page += 1) {
        const body = await ok(`${path}${path.includes("?") ? "&" : "?"}per_page=200&page=${page}`);
        items.push(...((body?.[key] as T[] | undefined) ?? []));
        if (!body?.links?.pages?.next) break;
      }
      return items;
    },
  };
}

const projectRefused = ({ status }: Reply): DeployError | null => status !== 403 ? null : fail(
  "This DigitalOcean token is not allowed to manage projects.",
  "Create a token with full access, or one that allows everything under project, and connect again.",
);

export function digitalOceanTarget(fetchFn: typeof fetch): TargetAdapter {
  const api = (credentials: Parameters<TargetAdapter["verify"]>[0]) =>
    client(fetchFn, credentialsFor(credentials, "digitalocean").token);

  type Api = ReturnType<typeof api>;

  /** null: the name is still free. */
  async function findProject({ all, call, error }: Api, { id, name }: ProjectSettings): Promise<Project | null> {
    if (id === "") return (await all<Project>("/projects", "projects")).find((p) => p.name === name) ?? null;
    const reply = await call(`/projects/${encodeURIComponent(id)}`);
    if (reply.status === 404) {
      throw fail(`The project ${name} no longer exists in your DigitalOcean account.`, "Choose another project in the server settings, then try again.");
    }
    if (reply.status >= 300) throw projectRefused(reply) ?? error(reply);
    return reply.body.project;
  }

  const offerOf = async ({ ok }: Api): Promise<DatabaseOffer> => (await ok("/databases/options"))?.options?.pg ?? {};

  /** The server, its disk and its database, by the names projects know them by. */
  async function resourcesOf({ all }: Api, record: DeploymentRecord): Promise<string[]> {
    const { settings } = record;
    const { region, database } = settings;
    const q = encodeURIComponent;
    const names = machinesOf(record).map((m) => m.name);
    const [droplets, volumes, clusters] = await Promise.all([
      Promise.all(names.map((name) => all<Droplet>(`/droplets?name=${q(name)}`, "droplets"))).then((found) => found.flat()),
      Promise.all(names.map((name) => all<Volume>(`/volumes?name=${q(`${name}-data`)}&region=${q(region)}`, "volumes"))).then((found) => found.flat()),
      database?.kind === "managed" ? all<Cluster>("/databases", "databases") : [],
    ]);
    return [
      ...droplets.filter((d) => names.includes(d.name) && d.region?.slug === region).map((d) => `do:droplet:${d.id}`),
      ...volumes.filter((v) => names.includes(v.name.replace(/-data$/, "")) && v.region?.slug === region).map((v) => `do:volume:${v.id}`),
      ...clusters.filter((c) => c.name === clusterOf(settings)).map((c) => `do:dbaas:${c.id}`),
    ];
  }

  const MACHINES = addressesOf("digitalocean_droplet");

  /** `go` starts an action and waits until the Droplet is `wanted`. One that is gone already needs nothing. */
  async function turn(ctx: PowerContext, addresses: string[], wanted: "off" | "active", work: (go: (action: string) => Promise<void>, state: () => Promise<string>) => Promise<void>): Promise<void> {
    const { call, ok, error } = api(ctx.credentials);
    for (const droplet of addresses.flatMap((address) => ctx.resources[address] ?? [])) {
      const path = `/droplets/${encodeURIComponent(droplet.id)}`;
      const state = async (): Promise<string> => {
        const reply = await call(path);
        if (reply.status === 404) return "gone";
        if (reply.status >= 300) throw error(reply);
        return reply.body?.droplet?.status ?? "";
      };
      ctx.note(`${wanted === "off" ? "Shutting down" : "Starting"} the server ${droplet.name}.`);
      await work((type) => reach(ctx, `The server ${droplet.name}`, {
        state, done: [wanted, "gone"], from: wanted === "off" ? "active" : "off", act: () => ok(`${path}/actions`, "POST", { type }), limitMs: 2 * 60_000,
      }), state);
    }
  }

  return {
    id: "digitalocean",

    power: {
      // A Droplet costs the same when it is off, until it is deleted. Everything worth keeping is on the volumes.
      deletes: MACHINES,
      // It is asked to stop by itself first, so that its databases are written out. Only then is the power cut.
      off: (ctx) => turn(ctx, MACHINES, "off", async (go, state) => {
        await go("shutdown").catch(async (problem: unknown) => {
          if (!(problem instanceof DeployError) || await state() !== "active") throw problem;
          await go("power_off");
        });
      }),
      // For one that was not deleted yet.
      on: (ctx) => turn(ctx, [...MACHINES].reverse(), "active", (go) => go("power_on")),
    },

    async verify(credentials) {
      const account = (await api(credentials).ok("/account"))?.account;
      if (account?.status === "locked") {
        throw fail("This DigitalOcean account is locked.", "Sign in to DigitalOcean to see what it needs, then connect again.");
      }
      const email: string = account?.email ?? "DigitalOcean account";
      // Resources belong to the team; its members share them.
      const accountId = account?.team?.uuid ? `team:${account.team.uuid}` : account?.uuid ? `account:${account.uuid}` : null;
      if (!accountId) throw unnamedAccount(VENDOR);
      return { accountId, accountLabel: account.team?.name ? `${email} (${account.team.name})` : email };
    },

    async options(credentials, region) {
      const client = api(credentials);
      const { all } = client;
      const notices: string[] = [];
      let projectsProblem: UserError | undefined;
      const [allRegions, allSizes, domains, projects, offer] = await Promise.all([
        all<Region>("/regions", "regions"),
        all<Size>("/sizes", "sizes"),
        all<{ name: string }>("/domains", "domains").catch(() => {
          notices.push("Could not list the domains in your DigitalOcean account, so you will need to add the DNS record yourself.");
          return [];
        }),
        all<Project>("/projects", "projects").catch((error: unknown) => {
          if (!(error instanceof DeployError)) throw error;
          projectsProblem = error.user;
          return [];
        }),
        // A token may not allow databases, and most products need none.
        offerOf(client).catch((): DatabaseOffer => ({})),
      ]);
      const choiceOf = ({ id, name }: Project): Choice => ({ value: id, label: name });
      const usual = projects.find((p) => p.is_default);
      const sizes = allSizes.filter(usable).sort(byPrice);
      // The documents live on a volume, which not every region has.
      const regions = allRegions
        .filter((r) => r.available && r.features.includes("storage") && sizes.some((s) => s.regions.includes(r.slug)))
        .sort((a, b) => a.name.localeCompare(b.name));
      const picked = regions.find((r) => r.slug === region) ?? regions.find((r) => r.slug === DEFAULT_REGION) ?? regions[0];
      if (!picked) throw noSuitableRegion(VENDOR);
      const offered = sizes
        .filter((s) => s.regions.includes(picked.slug))
        .map((s): Choice => ({
          value: s.slug,
          label: s.description ? `${s.description} (${s.slug})` : s.slug,
          detail: `${s.vcpus} vCPU, ${s.memory / 1024} GB memory`,
          monthlyUsd: s.price_monthly,
          memoryMb: s.memory,
          vcpus: s.vcpus,
          ...(s.slug.startsWith("g-") ? { steady: true } : {}),
        }));
      return {
        regions: regions.map((r) => ({ value: r.slug, label: r.name, detail: r.slug })),
        zones: [],
        databases: databasesIn(offer, picked.slug),
        sizes: offered,
        dnsZones: domains.map((d) => ({ value: d.name, label: d.name })).sort((a, b) => a.label.localeCompare(b.label)),
        defaults: {
          region: picked.slug,
          zone: "",
          size: (offered.find((s) => s.value === DEFAULT_SIZE) ?? offered[0])?.value ?? "",
        },
        projects: {
          choices: projects.map(choiceOf).sort((a, b) => a.label.localeCompare(b.label)), usual: usual ? choiceOf(usual) : null,
          ...(projectsProblem ? { problem: projectsProblem } : {}),
        },
        notices,
      };
    },

    validate: (s) => ({ ...validateCloud(s), ...projectError(s.project, 175), ...zoneNameError(s.domain, s.dnsZone) }),

    async prepare({ credentials, record, keyPair }) {
      const client = api(credentials);
      const { all, call, ok, error } = client;
      const { region, dnsZone, domain, database } = record.settings;
      const q = encodeURIComponent;
      if (isFresh(record)) {
        const named = (items: { name: string }[], wanted: string) => items.some((i) => i.name === wanted);
        const firewalls = await all<{ name: string }>("/firewalls", "firewalls");
        for (const { name } of machinesOf(record)) {
          const [droplets, volumes] = await Promise.all([
            all<{ name: string }>(`/droplets?name=${q(name)}`, "droplets"),
            all<{ name: string }>(`/volumes?name=${q(`${name}-data`)}&region=${q(region)}`, "volumes"),
          ]);
          if (named(droplets, name)) throw nameTaken(VENDOR, "server", name);
          if (named(volumes, `${name}-data`)) throw nameTaken(VENDOR, "disk", `${name}-data`);
          if (named(firewalls, name)) throw nameTaken(VENDOR, "firewall", name);
        }
      }
      if (!record.applied && database?.kind === "managed") {
        if (!databasesIn(await offerOf(client), region).some((s) => s.value === database.size)) {
          throw fail("DigitalOcean does not offer this database in the region you chose.", "Choose another size for the database or another region, or keep the database on the server.");
        }
        // After a deployment that stopped half-way, it can be the one made then.
        const cluster = clusterOf(record.settings);
        if (isFresh(record) && (await all<Cluster>("/databases", "databases")).some((c) => c.name === cluster)) throw nameTaken(VENDOR, "database", cluster);
      }
      if (mustCheckRecord(record)) {
        // DigitalOcean would accept a second record, and people would reach either server.
        const records = await all<{ type: string }>(`/domains/${q(dnsZone)}/records?name=${q(domain)}`, "domain_records");
        if (records.some((r) => ADDRESS_RECORDS.includes(r.type))) throw recordTaken(domain);
      }
      for (const { name, size } of record.hasResources ? machinesOf(record) : []) {
        // DigitalOcean refuses a size with a smaller disk only after the server has been turned off.
        const droplets = await all<Droplet>(`/droplets?name=${q(name)}`, "droplets");
        const current = droplets.find((d) => d.name === name && d.region?.slug === region);
        if (current && current.size_slug !== size) {
          const sizes = await all<Size>("/sizes", "sizes");
          const wanted = sizes.find((s) => s.slug === size);
          if (wanted && wanted.disk < current.disk) {
            const fitting = sizes
              .filter((s) => usable(s) && s.regions.includes(region) && s.disk >= current.disk)
              .sort(byPrice).slice(0, 5).map((s) => s.slug);
            throw fail(
              `The server ${name} cannot be changed to the size ${size}.`,
              `Its system disk has ${current.disk} GB, this size has only ${wanted.disk} GB, and DigitalOcean cannot make a disk smaller. ` +
                (fitting.length > 0 ? `Choose a size that fits, such as ${fitting.join(", ")}.` : "Keep the size the server has."),
            );
          }
        }
      }

      const fingerprint = keyFingerprint(keyPair.publicKey);
      const keyPath = `/account/keys/${fingerprint}`;
      const existing = await call(keyPath);
      if (existing.status === 404) {
        const added = await call("/account/keys", "POST", { name: `GordoLabs Deployer (${domain})`, public_key: keyPair.publicKey.trim() });
        // 422 also means "already in use": another run registered it a moment ago.
        if (added.status === 422) await ok(keyPath);
        else if (added.status >= 300) throw error(added);
      } else if (existing.status >= 300) {
        throw error(existing);
      }
      return { ssh_key_fingerprints: [fingerprint] };
    },

    vars: ({ record, keyPair }, prepared) => ({
      ...cloudVars(record),
      size: record.settings.size,
      dns_zone: record.settings.dnsZone,
      // Also without prepare(), as on a destroy: the variable is required.
      ssh_key_fingerprints: [keyFingerprint(keyPair.publicKey)],
      ...prepared,
    }),

    // Through the API and not by Terraform: a project outlives the server and may hold others, and a
    // destroy would empty and delete it. Servers with an older configuration can be moved this way too.
    async planProject({ credentials, record }) {
      const { project } = record.settings;
      if (!project) return null;
      const client = api(credentials);
      const found = await findProject(client, project);
      if (!found) return { name: project.name, create: true };
      if (record.hasResources) {
        const [mine, there] = await Promise.all([
          resourcesOf(client, record), client.all<{ urn: string }>(`/projects/${encodeURIComponent(found.id)}/resources`, "resources"),
        ]);
        if (mine.length > 0 && mine.every((urn) => there.some((r) => r.urn === urn))) return null;
      }
      return { name: found.name, create: false };
    },

    async placeInProject({ credentials, record }) {
      const client = api(credentials);
      const post = async (path: string, body: unknown) => {
        const reply = await client.call(path, "POST", body);
        if (reply.status >= 300) throw projectRefused(reply) ?? client.error(reply);
        return reply.body;
      };
      const wanted = record.settings.project!;
      const { id, name }: Project = await findProject(client, wanted)
        ?? (await post("/projects", { name: wanted.name, purpose: "Web Application", description: "Created by GordoLabs Deployer" })).project;
      const address = record.outputs ? [`do:floatingip:${record.outputs.publicIp}`] : [];
      const resources = [...await resourcesOf(client, record), ...address];
      const answer = await post(`/projects/${encodeURIComponent(id)}/resources`, { resources });
      const missed = ((answer?.resources ?? []) as { urn: string; status?: string }[])
        .filter((r) => resources.includes(r.urn) && (r.status === "not_found" || r.status === "service_down"));
      if (missed.length > 0) throw fail("DigitalOcean did not move all of the server's parts.", "Wait a minute, then try again.", missed.map((r) => `${r.urn}: ${r.status}`).join("\n"));
      return { id, name };
    },

    env: (credentials) => ({ DIGITALOCEAN_TOKEN: credentialsFor(credentials, "digitalocean").token.trim() }),
    secretsOf: (credentials) => [credentialsFor(credentials, "digitalocean").token.trim()],

    async cleanup({ credentials, keyPair }) {
      await api(credentials).call(`/account/keys/${keyFingerprint(keyPair.publicKey)}`, "DELETE").catch(() => undefined);
    },

    ssh: (record) => sshAt(record, "root"),
    resourceLabels: {
      digitalocean_droplet: "Server",
      digitalocean_volume: "Documents disk",
      terraform_data: "Password of the database",
      digitalocean_reserved_ip: "Fixed address",
      digitalocean_reserved_ip_assignment: "Fixed address connection",
      digitalocean_firewall: "Firewall",
      digitalocean_record: "DNS record",
      digitalocean_database_cluster: "Database",
      digitalocean_database_firewall: "Database firewall",
      digitalocean_tag: "Tag that lets the server into the database",
    },
    pricingUrl: "https://www.digitalocean.com/pricing",
    bootLogCommand: `sudo -n tail -n ${BOOT_LINES} /var/log/cloud-init-output.log`,
  };
}
