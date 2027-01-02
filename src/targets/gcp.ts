import type { Choice } from "../shared/contract";
import type { DeployError, PowerContext, StoredCredentials, TargetAdapter } from "../shared/internal";
import { BOOT_LINES } from "../ssh/boot-log";
import {
  ADDRESS_RECORDS, cloudVars, fail, inZone, machinesOf, isFresh, mustCheckRecord, nameTaken, noSuitableRegion, recordTaken, requestJson,
  sshAt, zoneMismatch, type Reply,
} from "./common";
import { accessToken, isTurnedOff, keyFileOf, projectOf, reasonsOf, secretsOf } from "./gcp-sign-in";
import { addressesOf, reach, vanished } from "./power";
import { validateCloud } from "./validate";

const VENDOR = "Google Cloud";
const DEFAULT_REGION = "us-central1";

const DEFAULT_SIZE = "e2-medium";

const SIZES: Choice[] = [
  { value: "e2-small", label: "Smallest (e2-small)", detail: "2 shared vCPU, 2 GB memory", memoryMb: 2048, vcpus: 2 },
  { value: "e2-medium", label: "Small (e2-medium)", detail: "2 shared vCPU, 4 GB memory", memoryMb: 4096, vcpus: 2 },
  { value: "e2-standard-2", label: "Medium (e2-standard-2)", detail: "2 vCPU, 8 GB memory", memoryMb: 8192, vcpus: 2 },
  { value: "n2-standard-2", label: "Steady (n2-standard-2)", detail: "2 vCPU, 8 GB memory", memoryMb: 8192, vcpus: 2, steady: true },
  { value: "e2-standard-4", label: "Large (e2-standard-4)", detail: "4 vCPU, 16 GB memory", memoryMb: 16384, vcpus: 4 },
  { value: "n2-standard-4", label: "Steady, large (n2-standard-4)", detail: "4 vCPU, 16 GB memory", memoryMb: 16384, vcpus: 4, steady: true },
  { value: "e2-standard-8", label: "Largest (e2-standard-8)", detail: "8 vCPU, 32 GB memory", memoryMb: 32768, vcpus: 8 },
  { value: "n2-standard-8", label: "Steady, largest (n2-standard-8)", detail: "8 vCPU, 32 GB memory", memoryMb: 32768, vcpus: 8, steady: true },
];

/** PostgreSQL in Cloud SQL. The sizes with a shared processor are left out: Google means them for tests, and promises nothing for them. */
const DATABASE_SIZES: Choice[] = [
  { value: "db-custom-1-3840", label: "Small (1 vCPU)", detail: "1 vCPU, 3.75 GB memory", memoryMb: 3840 },
  { value: "db-custom-2-7680", label: "Medium (2 vCPU)", detail: "2 vCPU, 7.5 GB memory", memoryMb: 7680 },
  { value: "db-custom-4-15360", label: "Large (4 vCPU)", detail: "4 vCPU, 15 GB memory", memoryMb: 15360 },
  { value: "db-custom-8-30720", label: "Largest (8 vCPU)", detail: "8 vCPU, 30 GB memory", memoryMb: 30720 },
];

type Api = "compute" | "dns" | "sql" | "directory" | "storage" | "iam";

/** `turnOn`: how. `roles`: what the service account needs there. */
const APIS: Record<Api, { name: string; url: (project: string) => string; turnOn: string; roles: string }> = {
  compute: {
    name: "Compute Engine API", url: (p) => `https://compute.googleapis.com/compute/v1/projects/${p}`,
    turnOn: "Use the button that opens the Compute Engine API page, choose Enable there, wait a minute, then try again.",
    roles: "the Compute Admin role, and DNS Administrator if the app should create the DNS record",
  },
  dns: {
    name: "Cloud DNS API", url: (p) => `https://dns.googleapis.com/dns/v1/projects/${p}`,
    turnOn: "Turn it on in the Google Cloud console, or choose to add the DNS record yourself.",
    roles: "the DNS Administrator role, or choose to add the DNS record yourself",
  },
  sql: {
    name: "Cloud SQL Admin API", url: (p) => `https://sqladmin.googleapis.com/v1/projects/${p}`,
    turnOn: "Where you chose the database, use the button that turns on what it needs, wait a minute, then try again.",
    roles: "the roles Cloud SQL Admin and Compute Network Admin",
  },
  directory: {
    name: "Service Directory API", url: (p) => `https://servicedirectory.googleapis.com/v1/projects/${p}`,
    turnOn: "Where you chose the database, use the button that turns on what it needs, wait a minute, then try again.",
    roles: "the roles Cloud SQL Admin and Compute Network Admin",
  },
  storage: {
    name: "Cloud Storage API", url: () => "https://storage.googleapis.com/storage/v1",
    turnOn: "Where you chose the storage for files, use the button that turns on what it needs, wait a minute, then try again.",
    roles: "the roles Storage Admin, Storage HMAC Key Admin and Service Account Admin",
  },
  iam: {
    name: "Identity and Access Management (IAM) API", url: (p) => `https://iam.googleapis.com/v1/projects/${p}`,
    turnOn: "Where you chose the storage for files, use the button that turns on what it needs, wait a minute, then try again.",
    roles: "the roles Storage Admin, Storage HMAC Key Admin and Service Account Admin",
  },
};

function errorFor(reply: Reply, api: Api): DeployError {
  const { status } = reply;
  const { name, turnOn, roles } = APIS[api];
  if (isTurnedOff(reply)) return fail(`The ${name} is turned off in this Google Cloud project.`, turnOn);
  if (reasonsOf(reply).includes("BILLING_DISABLED")) {
    return fail("This Google Cloud project has no billing account.", "Link a billing account to the project in the Google Cloud console, then try again.");
  }
  if (status === 401) return fail("Google Cloud did not accept this sign-in.", "Connect again. If you use a key file, create a new JSON key for the service account first.");
  if (status === 403) {
    return fail("This service account is not allowed to do what a deployment needs.", `In Google Cloud, give the service account ${roles}. Wait a minute, then try again.`);
  }
  if (status === 404) return fail("Google Cloud could not find something this deployment needs.", "Check the project, region and zone, then try again.");
  if (status === 409) return fail("Google Cloud is still busy with an earlier change.", "Wait a few minutes, then try again.");
  return fail(`Google Cloud answered with an error (${status}).`, "Wait a minute, then try again.");
}

async function connect(fetchFn: typeof fetch, credentials: StoredCredentials) {
  const projectId = projectOf(credentials);
  const token = await accessToken(fetchFn, credentials);
  const urlOf = (api: Api, segments: string[], query: Record<string, string> = {}): string => {
    const search = new URLSearchParams(query).toString();
    return `${APIS[api].url(encodeURIComponent(projectId))}${segments.map((s) => `/${encodeURIComponent(s)}`).join("")}${search ? `?${search}` : ""}`;
  };
  /** null on 404. Path segments are encoded here. */
  const find = async (api: Api, segments: string[], query?: Record<string, string>) => {
    const reply = await requestJson(fetchFn, VENDOR, urlOf(api, segments, query), { headers: { authorization: `Bearer ${token}` } });
    if (reply.status === 404) return null;
    if (reply.status >= 300) throw errorFor(reply, api);
    return reply.body;
  };
  const get: typeof find = async (api, segments, query) => {
    const body = await find(api, segments, query);
    if (body === null) throw errorFor({ status: 404, body: null }, api);
    return body;
  };
  return {
    projectId,
    async send(method: "POST" | "PATCH", api: Api, segments: string[], json?: unknown) {
      const reply = await requestJson(fetchFn, VENDOR, urlOf(api, segments), {
        method, headers: { authorization: `Bearer ${token}`, ...(json ? { "content-type": "application/json" } : {}) }, ...(json ? { body: JSON.stringify(json) } : {}),
      });
      if (reply.status >= 300) throw errorFor(reply, api);
      return reply.body;
    },
    find,
    get,
    /** For a service that only Google itself uses on behalf of the account: whether the account may look there says nothing. */
    async mustBeOn(api: Api, segments: string[]): Promise<void> {
      const reply = await requestJson(fetchFn, VENDOR, urlOf(api, segments, { pageSize: "1" }), { headers: { authorization: `Bearer ${token}` } });
      if (isTurnedOff(reply)) throw errorFor(reply, api);
    },
    async all<T>(api: Api, segments: string[], field: string, query: Record<string, string> = {}): Promise<T[]> {
      const items: T[] = [];
      let pageToken = "";
      for (let page = 0; page < 50; page += 1) {
        const body = await get(api, segments, pageToken ? { ...query, pageToken } : query);
        items.push(...((body?.[field] as T[] | undefined) ?? []));
        pageToken = body?.nextPageToken ?? "";
        if (!pageToken) break;
      }
      return items;
    },
  };
}
type Connection = Awaited<ReturnType<typeof connect>>;

interface ManagedZone { name: string; dnsName: string; visibility?: string }
const bareName = (zone: ManagedZone): string => zone.dnsName.replace(/\.$/, "");

export function gcpTarget(fetchFn: typeof fetch): TargetAdapter {
  const MACHINES = addressesOf("google_compute_instance");

  async function turnMachines(ctx: PowerContext, { find, send }: Connection, on: boolean): Promise<void> {
    for (const address of on ? [...MACHINES].reverse() : MACHINES) {
      const machine = ctx.resources[address];
      if (!machine) continue;
      const path = ["zones", ctx.record.settings.zone, "instances", machine.name];
      ctx.note(`${on ? "Starting" : "Shutting down"} the server ${machine.name}.`);
      await reach(ctx, `The server ${machine.name}`, {
        state: async () => {
          const found = await find("compute", path);
          if (found === null) throw vanished(VENDOR, `The server ${machine.name}`);
          return found.status ?? "";
        },
        done: [on ? "RUNNING" : "TERMINATED"], from: on ? "TERMINATED" : "RUNNING", act: () => send("POST", "compute", [...path, on ? "start" : "stop"]),
      });
    }
  }

  async function turnDatabase(ctx: PowerContext, { find, send }: Connection, on: boolean): Promise<void> {
    const database = ctx.resources["google_sql_database_instance.this[0]"];
    if (!database) return;
    const path = ["instances", database.name];
    let change = "";
    ctx.note(`${on ? "Starting" : "Stopping"} the database ${database.name}. This can take several minutes.`);
    await reach(ctx, "The database", {
      // Google calls a stopped database RUNNABLE. Whether it is to run is in its settings, and whether it got there in the operation.
      state: async () => {
        const found = await find("sql", path);
        if (found === null) throw vanished(VENDOR, "The database");
        const last = change ? await find("sql", ["operations", change]) : (await find("sql", ["operations"], { instance: database.name, maxResults: "1" }))?.items?.[0];
        if (last && last.status !== "DONE") return "busy";
        if (change && last?.error) {
          throw fail(`Google Cloud could not ${on ? "start" : "stop"} the database.`, "Wait a few minutes, then try again. The Operations page of the database in the Google Cloud console may say more.");
        }
        return found.state === "RUNNABLE" ? found.settings?.activationPolicy ?? "" : found.state ?? "";
      },
      done: [on ? "ALWAYS" : "NEVER"], from: on ? "NEVER" : "ALWAYS",
      act: async () => {
        change = (await send("PATCH", "sql", path, { settings: { activationPolicy: on ? "ALWAYS" : "NEVER" } }))?.name ?? "";
      },
    });
  }

  return {
    id: "gcp",
    power: {
      async off(ctx) {
        const connection = await connect(fetchFn, ctx.credentials);
        await turnMachines(ctx, connection, false);
        await turnDatabase(ctx, connection, false);
      },
      deletes: [],
      async on(ctx) {
        const connection = await connect(fetchFn, ctx.credentials);
        await turnDatabase(ctx, connection, true);
        await turnMachines(ctx, connection, true);
      },
      // For the last backup, which a stopped database can't make.
      async beforeDelete(ctx) {
        if (ctx.resources["google_sql_database_instance.this[0]"]) await turnDatabase(ctx, await connect(fetchFn, ctx.credentials), true);
      },
    },

    async verify(credentials) {
      const { get, projectId } = await connect(fetchFn, credentials);
      await get("compute", []);
      return { accountId: projectId, accountLabel: `Project ${projectId}` };
    },

    async options(credentials, region) {
      const { all } = await connect(fetchFn, credentials);
      const notices: string[] = [];
      const [allZones, managed] = await Promise.all([
        all<{ name: string; status: string }>("compute", ["zones"], "items"),
        all<ManagedZone>("dns", ["managedZones"], "managedZones").catch((): ManagedZone[] => {
          notices.push(
            "Could not list the zones in Cloud DNS (it may be turned off, or not allowed for this service account), so you will need to add the DNS record yourself.",
          );
          return [];
        }),
      ]);
      // "us-central1-a" is an ordinary zone; "us-central1-ai1a" is a special one without these machines.
      const names = allZones.filter((z) => z.status === "UP" && /-[a-z]$/.test(z.name)).map((z) => z.name).sort();
      const regions = [...new Set(names.map((z) => z.slice(0, -2)))];
      const picked = regions.find((r) => r === region) ?? regions.find((r) => r === DEFAULT_REGION) ?? regions[0];
      if (!picked) throw noSuitableRegion(VENDOR);
      const zones = names.filter((z) => z.slice(0, -2) === picked);
      return {
        regions: regions.map((r) => ({ value: r, label: r })),
        zones: zones.map((z) => ({ value: z, label: z })),
        sizes: SIZES,
        dnsZones: managed
          .filter((z) => z.visibility !== "private")
          .map((z) => ({ value: z.name, label: bareName(z), detail: z.name }))
          .sort((a, b) => a.label.localeCompare(b.label)),
        defaults: { region: picked, zone: zones[0]!, size: DEFAULT_SIZE },
        projects: null, databases: DATABASE_SIZES,
        notices,
      };
    },

    // The zone value is Cloud DNS's own name for it, so prepare() checks that it holds the domain.
    validate: (s) => ({
      ...validateCloud(s),
      ...(s.region && /^[a-z]$/.test(s.zone.startsWith(`${s.region}-`) ? s.zone.slice(s.region.length + 1) : "")
        ? {}
        : { zone: "Choose a zone in the chosen region." }),
      ...(s.storage?.kind === "managed" && /^goog|g[o0]{2}g[l1]e/.test(s.name) ? { name: "Google keeps its own name for itself, and the storage for files is named after this. Choose a name without it." } : {}),
    }),

    async prepare({ credentials, record }) {
      const { find, get, all, mustBeOn, projectId } = await connect(fetchFn, credentials);
      const { name, region, zone, dnsZone, domain, database, storage } = record.settings;

      const network = await find("compute", ["global", "networks", "default"]);
      if (network === null || network?.autoCreateSubnetworks === false) {
        throw fail(
          network === null ? 'This Google Cloud project has no network named "default".' : 'The "default" network in this Google Cloud project has no automatic subnets.',
          "The server needs a network named default with automatic subnets. Create one under VPC networks in the Google Cloud console, or use another project.",
        );
      }
      for (const size of new Set(machinesOf(record).map((m) => m.size))) {
        if ((await find("compute", ["zones", zone, "machineTypes", size])) === null) {
          throw fail(`Google Cloud does not offer the size ${size} in ${zone}.`, "Choose another size or another zone in the settings.");
        }
      }

      // Before anything is made: each of these would stop a deployment half-way.
      if (!record.applied && database?.kind === "managed") {
        await get("sql", ["instances"], { maxResults: "1" });
        await mustBeOn("directory", ["locations", region, "namespaces"]);
      }
      if (!record.applied && storage?.kind === "managed") {
        await get("storage", ["b"], { project: projectId, maxResults: "1" });
        await get("storage", ["projects", projectId, "hmacKeys"], { maxResults: "1" });
        await get("iam", ["serviceAccounts"], { pageSize: "1" });
      }

      if (isFresh(record)) {
        const wanted: [string, string, string[]][] = [
          ["server", name, ["zones", zone, "instances"]],
          ["disk", `${name}-data`, ["zones", zone, "disks"]],
          ["fixed address", name, ["regions", region, "addresses"]],
          ["firewall rule", `${name}-web`, ["global", "firewalls"]],
          ["firewall rule", `${name}-ssh`, ["global", "firewalls"]],
          ["firewall rule", `${name}-deny-ssh`, ["global", "firewalls"]],
          ["firewall rule", `${name}-deny-web`, ["global", "firewalls"]],
          ...(database?.kind === "machine" ? [
            ["server", `${name}-db`, ["zones", zone, "instances"]],
            ["disk", `${name}-db-data`, ["zones", zone, "disks"]],
            ["firewall rule", `${name}-db`, ["global", "firewalls"]],
            ["firewall rule", `${name}-db-deny`, ["global", "firewalls"]],
          ] as [string, string, string[]][] : []),
          ...(database?.kind === "managed" ? [
            ["fixed address", `${name}-db`, ["regions", region, "addresses"]],
            ["forwarding rule", `${name}-db`, ["regions", region, "forwardingRules"]],
          ] as [string, string, string[]][] : []),
        ];
        const found = await Promise.all(wanted.map(([, resource, path]) => find("compute", [...path, resource])));
        const taken = wanted.find((_, i) => found[i] !== null);
        if (taken) throw nameTaken(VENDOR, taken[0], taken[1]);
      }

      if (dnsZone) {
        const chosen = (await find("dns", ["managedZones", dnsZone])) as ManagedZone | null;
        if (!chosen) {
          throw fail("The chosen DNS zone no longer exists in this Google Cloud project.", "Choose another zone in the settings, or choose to add the DNS record yourself.");
        }
        const managed = bareName(chosen);
        if (!inZone(domain, managed)) throw zoneMismatch(domain, managed);
        if (mustCheckRecord(record)) {
          const records = await all<{ type: string }>("dns", ["managedZones", dnsZone, "rrsets"], "rrsets", { name: `${domain}.` });
          if (records.some((r) => ADDRESS_RECORDS.includes(r.type))) throw recordTaken(domain);
        }
      }
      return {};
    },

    vars: ({ credentials, record, keyPair }, prepared) => ({
      ...cloudVars(record),
      project: projectOf(credentials),
      zone: record.settings.zone,
      machine_type: record.settings.size,
      ssh_public_key: keyPair.publicKey.trim(),
      dns_managed_zone: record.settings.dnsZone,
      // The default network lets everyone reach port 22; the app promises that nobody else can.
      close_other_ssh: true,
      ...prepared,
    }),

    env(credentials): Record<string, string> {
      const file = keyFileOf(credentials);
      return file ? { GOOGLE_CREDENTIALS: file } : {};
    },
    async session(credentials): Promise<Record<string, string>> {
      return keyFileOf(credentials) ? {} : { GOOGLE_OAUTH_ACCESS_TOKEN: await accessToken(fetchFn, credentials) };
    },
    secretsOf,

    async cleanup() {},
    ssh: (record) => sshAt(record, "draftmesh"),
    resourceLabels: {
      google_compute_instance: "Server",
      google_compute_disk: "Documents disk",
      terraform_data: "Names and passwords",
      google_compute_address: "Fixed address",
      google_compute_firewall: "Firewall",
      google_dns_record_set: "DNS record",
      google_sql_database_instance: "Database",
      google_sql_database: "Database",
      google_sql_user: "Sign-in to the database",
      google_compute_forwarding_rule: "Private way to the database",
      google_storage_bucket: "Storage for files",
      google_storage_bucket_iam_member: "Access to the storage",
      google_service_account: "Account for the storage",
      google_storage_hmac_key: "Key for the storage",
    },
    pricingUrl: "https://cloud.google.com/compute/all-pricing",
    bootLogCommand: `sudo -n journalctl -u google-startup-scripts.service -n ${BOOT_LINES} --no-pager -o cat`,
  };
}
