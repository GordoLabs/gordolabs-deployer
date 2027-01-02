import type { Choice } from "../shared/contract";
import { DeployError, type DeploymentRecord, type PowerContext, type StoredCredentials, type TargetAdapter } from "../shared/internal";
import { BOOT_LINES } from "../ssh/boot-log";
import {
  ADDRESS_RECORDS, cloudVars, credentialsFor, fail, inZone, isFresh, machinesOf, mustCheckRecord, nameTaken, noDnsList, noSuitableRegion, recordTaken, requestJson,
  sshAt, type Reply,
} from "./common";
import { addressesOf, reach, vanished } from "./power";
import { validateCloud, zoneNameError } from "./validate";

const VENDOR = "Azure";
const API = "https://management.azure.com";
const DEFAULT_REGION = "eastus2";
const DEFAULT_SIZE = "Standard_B2als_v2";

/** What each part of Azure's interface wants to be asked with. */
const VERSION = {
  subscriptions: "2022-12-01", groups: "2024-03-01", providers: "2021-04-01", skus: "2021-07-01", machines: "2024-07-01", dns: "2018-05-01", postgres: "2024-08-01",
};

/**
 * x86-64, with premium disks. Azure opens only some kinds of processor to a subscription, above all to a new one, and not the same ones in
 * each region. So each size has others like it, from first choice to last. The older B and v3 sizes are closed to new subscriptions since July 2026.
 */
const LIKE: [Omit<Choice, "value" | "label"> & { name: string }, sizes: string[]][] = [
  [{ name: "Small", detail: "2 shared vCPU, 4 GB memory", memoryMb: 4096, vcpus: 2 }, ["B2als_v2", "B2ls_v2"]],
  [{ name: "Medium", detail: "2 shared vCPU, 8 GB memory", memoryMb: 8192, vcpus: 2 }, ["B2as_v2", "B2s_v2"]],
  [{ name: "Steady", detail: "2 vCPU, 8 GB memory", memoryMb: 8192, vcpus: 2, steady: true }, ["D2as_v5", "D2s_v5", "D2as_v6", "D2as_v7"]],
  [{ name: "Large", detail: "4 shared vCPU, 16 GB memory", memoryMb: 16384, vcpus: 4 }, ["B4as_v2", "B4s_v2"]],
  [{ name: "Steady, large", detail: "4 vCPU, 16 GB memory", memoryMb: 16384, vcpus: 4, steady: true }, ["D4as_v5", "D4s_v5", "D4as_v6", "D4as_v7"]],
  [{ name: "Largest", detail: "8 shared vCPU, 32 GB memory", memoryMb: 32768, vcpus: 8 }, ["B8as_v2", "B8s_v2"]],
  [{ name: "Steady, largest", detail: "8 vCPU, 32 GB memory", memoryMb: 32768, vcpus: 8, steady: true }, ["D8as_v5", "D8s_v5", "D8as_v6", "D8as_v7"]],
];
/** null: not known yet, so the first of each. */
const sizesFrom = (skus: Sku[] | null): Choice[] => LIKE.flatMap(([{ name, ...rest }, sizes]) => {
  const size = skus === null ? sizes[0] : sizes.find((s) => skus.some((sku) => sku.name === `Standard_${s}`));
  return size ? [{ value: `Standard_${size}`, label: `${name} (${size.replace("_", " ")})`, ...rest }] : [];
});
/** Large regions, asked when the chosen one has nothing for the subscription. */
const OTHER_REGIONS = ["eastus2", "centralus", "westus3", "westus2", "canadacentral", "northeurope", "swedencentral", "westeurope", "uksouth", "australiaeast"];

/** PostgreSQL on one server. Terraform's names: the tier comes first. */
const DATABASE_SIZES: Choice[] = [
  { value: "B_Standard_B1ms", label: "Small (B1ms)", detail: "1 vCPU, 2 GB memory", memoryMb: 2048 },
  { value: "B_Standard_B2s", label: "Medium (B2s)", detail: "2 vCPU, 4 GB memory", memoryMb: 4096 },
  { value: "B_Standard_B2ms", label: "Large (B2ms)", detail: "2 vCPU, 8 GB memory", memoryMb: 8192 },
  { value: "B_Standard_B4ms", label: "Largest (B4ms)", detail: "4 vCPU, 16 GB memory", memoryMb: 16384 },
];

interface Account { tenantId: string; clientId: string; clientSecret: string; subscriptionId: string }
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

function accountOf(credentials: StoredCredentials): Account {
  const { tenantId, clientId, clientSecret, subscriptionId } = credentialsFor(credentials, "azure");
  const id = (value: string): string => value.trim().toLowerCase();
  return { tenantId: id(tenantId), clientId: id(clientId), subscriptionId: id(subscriptionId), clientSecret: clientSecret.trim() };
}

async function accessToken(fetchFn: typeof fetch, { tenantId, clientId, clientSecret, subscriptionId }: Account): Promise<string> {
  for (const [name, value] of [["directory (tenant) ID", tenantId], ["application (client) ID", clientId], ["subscription ID", subscriptionId]] as const) {
    if (!UUID.test(value)) throw fail(`This is not a ${name}.`, "It looks like 00000000-0000-0000-0000-000000000000. Copy it again from the Azure portal.");
  }
  const { status, body } = await requestJson(fetchFn, VENDOR, `https://login.microsoftonline.com/${tenantId}/oauth2/v2.0/token`, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret, scope: `${API}/.default` }),
  });
  if (status === 200 && typeof body?.access_token === "string") return body.access_token;
  const code = /AADSTS(\d+)/.exec(String(body?.error_description ?? ""))?.[1];
  if (code === "7000215") throw fail("Azure did not accept this client secret.", "Copy the secret's Value, not its Secret ID. Azure shows the value only once: if it is gone, create a new client secret.");
  if (code === "7000222") throw fail("This client secret has expired.", "Create a new client secret for the app registration, and connect with it.");
  if (code === "700016") throw fail("Azure does not know this application (client) ID in your directory.", "Copy both IDs again from the overview page of the app registration.");
  if (code === "90002" || code === "900023") throw fail("Azure does not know this directory (tenant) ID.", "Copy it again from the overview page of the app registration.");
  if (code === undefined && (status >= 500 || status === 429)) throw fail(`Azure answered with an error (${status}).`, "Wait a minute, then try again.");
  throw fail(
    "Azure did not accept these sign-in details.",
    "Check that the app registration still exists, and create a new client secret. Your organization may also have rules for such sign-ins: then ask its Azure administrator.",
    code && `AADSTS${code}`,
  );
}

const codeOf = ({ body }: Reply): string => (typeof body?.error?.code === "string" ? body.error.code : typeof body?.code === "string" ? body.code : "");
/** A new subscription has most services turned off. Terraform turns on the ones it needs. */
const isTurnedOff = (reply: Reply): boolean => /^(MissingSubscriptionRegistration|NoRegisteredProviderFound|SubscriptionNotRegistered)$/.test(codeOf(reply));

function errorFor(reply: Reply): DeployError {
  const { status } = reply;
  const code = codeOf(reply);
  if (status === 401) return fail("Azure did not accept these sign-in details.", "Create a new client secret for the app registration, and connect again.");
  if (/^(AllocationFailed|ZonalAllocationFailed|OverconstrainedAllocationRequest|SkuNotAvailable)$/.test(code)) return noServerLeft();
  if (/quota/i.test(code) || code === "OperationNotAllowed") {
    return fail("Azure does not allow this at the moment.", "Your subscription may have reached a limit. Look under Quotas in the Azure portal, then try again.", code);
  }
  if (/^(ReadOnlyDisabledSubscription|SubscriptionDisabled|DisabledSubscription)$/.test(code)) return turnedOffSubscription();
  if (code === "RequestDisallowedByPolicy") return fail("A policy of your Azure subscription does not allow this.", "A free trial allows only some regions: try another one. In a company, ask the administrator of your Azure subscription which regions and sizes you may use.");
  if (status === 403 || code === "SubscriptionNotFound") {
    return fail(
      "This app registration is not allowed to do what a deployment needs.",
      "In the Azure portal, open the subscription, then Access control (IAM), and give the app registration the role Contributor. Azure lists it among the members only when you search for its name. Check the subscription ID too. A new role can take a few minutes to work.",
    );
  }
  if (status === 404) return fail("Azure could not find something this deployment needs.", "Check the subscription and the region, then try again.");
  if (status === 429) return fail("Azure is receiving too many requests from this subscription.", "Wait a few minutes, then try again.");
  return fail(`Azure answered with an error (${status}).`, "Wait a minute, then try again.", code || undefined);
}

const noServerLeft = (): DeployError =>
  fail("Azure has no free server of this size right now.", "Try again in a few minutes. This is at Azure and not about your account, and it usually passes.");
const turnedOffSubscription = (): DeployError =>
  fail("This Azure subscription is turned off.", "Open the subscription in the Azure portal to see what it needs, such as a payment method, then connect again.");

async function connect(fetchFn: typeof fetch, credentials: StoredCredentials) {
  const account = accountOf(credentials);
  const authorization = `Bearer ${await accessToken(fetchFn, account)}`;
  const subscription = `/subscriptions/${account.subscriptionId}`;
  const call = (path: string, version: string, method = "GET"): Promise<Reply> =>
    requestJson(fetchFn, VENDOR, `${API}${path}${path.includes("?") ? "&" : "?"}api-version=${version}`, { method, headers: { authorization } });
  /**
   * A new subscription has most services turned off, and not every service says so: Azure DNS answers that the subscription does not
   * exist. So this asks for the service itself.
   */
  const isOff = async (path: string): Promise<boolean> => {
    const service = /^\/subscriptions\/[^/]+\/(?:resourceGroups\/[^/]+\/)?providers\/(Microsoft\.\w+)\//.exec(path)?.[1];
    if (!service) return false;
    const { status, body } = await call(`${subscription}/providers/${service}`, VERSION.providers);
    return status === 200 && typeof body?.registrationState === "string" && body.registrationState !== "Registered";
  };
  /** null when it is not there, or the service is turned off and so has nothing. */
  const find = async (path: string, version: string) => {
    const reply = await call(path, version);
    if (isTurnedOff(reply) || (reply.status === 404 && codeOf(reply) !== "SubscriptionNotFound")) return null;
    if (reply.status >= 400 && reply.status < 500 && reply.status !== 401 && reply.status !== 429 && (await isOff(path))) return null;
    if (reply.status >= 300) throw errorFor(reply);
    return reply.body;
  };
  return {
    subscription, find, isOff,
    async post(path: string, version: string): Promise<void> {
      const reply = await call(path, version, "POST");
      if (reply.status >= 300) throw errorFor(reply);
    },
    /** Every page, or null as for find(). */
    async all<T>(path: string, version: string): Promise<T[] | null> {
      let body = await find(path, version);
      if (body === null) return null;
      const items: T[] = [...((body?.value as T[] | undefined) ?? [])];
      // The token goes to no address but this one, whatever the answer says.
      for (let page = 1; page < 50 && typeof body?.nextLink === "string" && body.nextLink.startsWith(`${API}/`); page += 1) {
        const reply = await requestJson(fetchFn, VENDOR, body.nextLink, { headers: { authorization } });
        if (reply.status >= 300) throw errorFor(reply);
        body = reply.body;
        items.push(...((body?.value as T[] | undefined) ?? []));
      }
      return items;
    },
  };
}
type Api = Awaited<ReturnType<typeof connect>>;

interface Location { name: string; displayName: string; metadata?: { regionType?: string } }
interface Sku { resourceType: string; name: string; family?: string; capabilities?: { name: string; value: string }[]; restrictions?: { type: string }[] }
interface Capability { restricted?: string; supportedServerEditions?: { supportedServerSkus?: { name: string }[] }[] }
interface Limit { name: { value: string; localizedValue?: string }; currentValue: number; limit: number }
interface Zone { id: string; name: string; properties?: { zoneType?: string } }

/** Azure refuses to change a server to a size that attaches its disks another way, so only those that can do it the usual way. */
const takesDisks = ({ name, capabilities }: Sku): boolean => {
  const ways = capabilities?.find((c) => c.name === "DiskControllerTypes")?.value;
  return ways === undefined ? !/_v[67]$/.test(name) : /\bSCSI\b/i.test(ways);
};

/** The sizes this subscription may use in the region. null: not known yet. */
async function skusIn({ all, isOff, subscription }: Api, region: string): Promise<Sku[] | null> {
  const skus = await all<Sku>(`${subscription}/providers/Microsoft.Compute/skus?$filter=${encodeURIComponent(`location eq '${region}'`)}`, VERSION.skus);
  const machines = (skus ?? []).filter((s) => s.resourceType === "virtualMachines");
  // An empty list says nothing while the service is turned off.
  if (skus === null || (machines.length === 0 && (await isOff(`${subscription}/providers/Microsoft.Compute/skus`)))) return null;
  return machines.filter((s) => takesDisks(s) && !s.restrictions?.some((r) => r.type === "Location"));
}

async function databasesIn({ all, subscription }: Api, region: string): Promise<Choice[]> {
  const found = await all<Capability>(`${subscription}/providers/Microsoft.DBforPostgreSQL/locations/${encodeURIComponent(region)}/capabilities`, VERSION.postgres);
  if (found === null) return DATABASE_SIZES;
  const names = new Set(found.filter((c) => c.restricted !== "Enabled")
    .flatMap((c) => c.supportedServerEditions ?? []).flatMap((e) => e.supportedServerSkus ?? []).map((s) => s.name.toLowerCase()));
  return DATABASE_SIZES.filter((s) => names.has(s.value.replace(/^[A-Z]+_/, "").toLowerCase()));
}

/** A zone can have the same name as one in another resource group, so the group comes along. */
const zoneValue = ({ id, name }: Zone): string => `${/\/resourceGroups\/([^/]+)\//i.exec(id)?.[1] ?? ""}/${name}`;
const splitZone = (value: string): { group: string; zone: string } => {
  const at = value.lastIndexOf("/");
  return { group: value.slice(0, Math.max(at, 0)), zone: value.slice(at + 1) };
};

/** Azure refuses these in names that become part of an address on the internet, as the one of a database does. */
const RESERVED = /microsoft|windows|^login|^xbox|(^|-)(azure|office|office365|bing|skype|excel|outlook|sharepoint|exchange|access|dynamics|onedrive)(-|$)/;

/** Azure's limits are low for a new subscription, and a deployment that hits one stops half-way. */
async function checkLimits({ all, subscription }: Api, record: DeploymentRecord, skus: Sku[]): Promise<void> {
  const { region } = record.settings;
  const limits = await all<Limit>(`${subscription}/providers/Microsoft.Compute/locations/${encodeURIComponent(region)}/usages`, VERSION.machines);
  const needed = new Map<string, number>();
  for (const { size } of machinesOf(record)) {
    const sku = skus.find((s) => s.name === size);
    const cores = Number(sku?.capabilities?.find((c) => c.name === "vCPUs")?.value ?? 0);
    for (const kind of ["cores", ...(sku?.family ? [sku.family] : [])]) needed.set(kind.toLowerCase(), (needed.get(kind.toLowerCase()) ?? 0) + cores);
  }
  for (const { name, currentValue, limit } of limits ?? []) {
    const cores = needed.get(name.value.toLowerCase()) ?? 0;
    if (cores === 0 || currentValue + cores <= limit) continue;
    throw fail(
      "Your Azure subscription does not allow enough processors for this.",
      `This deployment needs ${cores} of the kind "${name.localizedValue ?? name.value}" in this region. The limit is ${limit}, and ${currentValue} are in use. Ask for more under Quotas in the Azure portal, which often takes minutes, or choose another size or region.`,
    );
  }
}

export function azureTarget(fetchFn: typeof fetch): TargetAdapter {
  const MACHINES = addressesOf("azurerm_linux_virtual_machine");

  /** From the state, which can come from another Deployer: it must not lead anywhere else with the token. */
  const pathOf = (id: string): string => {
    if (!/^\/subscriptions\/[A-Za-z0-9_.()/-]+$/.test(id)) throw new Error("This is not the id of something in Azure.");
    return id;
  };

  async function turnMachine(ctx: PowerContext, { find, post }: Api, address: string, on: boolean): Promise<void> {
    const machine = ctx.resources[address];
    if (!machine) return;
    const path = pathOf(machine.id);
    const what = `The server ${machine.name}`;
    let failures = 0;
    let asked = false;
    ctx.note(`${on ? "Starting" : "Shutting down"} the server ${machine.name}.`);
    await reach(ctx, what, {
      state: async () => {
        const view = await find(`${path}/instanceView`, VERSION.machines);
        if (view === null) throw vanished(VENDOR, what);
        const codes = ((view.statuses ?? []) as { code?: string }[]).map((s) => s.code ?? "");
        const power = codes.find((c) => c.startsWith("PowerState/"))?.slice(11) ?? "";
        // A start that fails shows only here. A failure from before can still stand here at first.
        if (on && asked && power === "deallocated" && codes.some((c) => c.startsWith("ProvisioningState/failed")) && (failures += 1) > 3) throw noServerLeft();
        // Shut down from the inside, it still costs its full price, and starts like any other.
        return power === "stopped" ? (on ? "deallocated" : "running") : power;
      },
      done: [on ? "running" : "deallocated"], from: on ? "deallocated" : "running",
      act: () => {
        asked = true;
        return post(`${path}/${on ? "start" : "deallocate"}`, VERSION.machines);
      },
    });
  }

  async function turnDatabase(ctx: PowerContext, { find, post }: Api, on: boolean): Promise<void> {
    const database = ctx.resources["azurerm_postgresql_flexible_server.this[0]"];
    if (!database) return;
    const path = pathOf(database.id);
    ctx.note(`${on ? "Starting" : "Stopping"} the database ${database.name}. ${on ? "This can take several minutes." : "Azure finishes this by itself."}`);
    await reach(ctx, "The database", {
      state: async () => {
        const found = await find(path, VERSION.postgres);
        if (found === null || found.properties?.state === "Dropping") throw vanished(VENDOR, "The database");
        return found.properties?.state ?? "";
      },
      // Nothing waits for the end of a stop: keepOff() looks again later.
      done: on ? ["Ready"] : ["Stopping", "Stopped"], from: on ? "Stopped" : "Ready", act: () => post(`${path}/${on ? "start" : "stop"}`, VERSION.postgres),
    });
  }

  return {
    id: "azure",
    power: {
      async off(ctx) {
        const api = await connect(fetchFn, ctx.credentials);
        for (const address of MACHINES) await turnMachine(ctx, api, address, false);
        await turnDatabase(ctx, api, false);
      },
      // A server that is deallocated costs nothing but its disks.
      deletes: [],
      async on(ctx) {
        const api = await connect(fetchFn, ctx.credentials);
        await turnDatabase(ctx, api, true);
        for (const address of [...MACHINES].reverse()) await turnMachine(ctx, api, address, true);
      },
      // Azure keeps a database stopped for seven days.
      keepOff: async (ctx) => turnDatabase(ctx, await connect(fetchFn, ctx.credentials), false),
      // While it is stopped, Azure takes no other requests for it.
      beforeDelete: async (ctx) => turnDatabase(ctx, await connect(fetchFn, ctx.credentials), true),
    },

    async stopToReplace(ctx, addresses) {
      const api = await connect(fetchFn, ctx.credentials);
      for (const address of MACHINES.filter((a) => addresses.includes(a))) {
        // One that somebody has deleted holds no disk any more.
        if (ctx.resources[address] && (await api.find(pathOf(ctx.resources[address].id), VERSION.machines)) !== null) await turnMachine(ctx, api, address, false);
      }
    },

    async verify(credentials) {
      const { find, subscription } = await connect(fetchFn, credentials);
      const found = await find(subscription, VERSION.subscriptions);
      // Without a role there, Azure says that it does not exist.
      if (found === null) throw errorFor({ status: 403, body: null });
      if (found.state === "Disabled" || found.state === "Deleted") throw turnedOffSubscription();
      const id = subscription.split("/").at(-1)!;
      return { accountId: id, accountLabel: found.displayName ? `${found.displayName} (${id})` : `Subscription ${id}` };
    },

    async options(credentials, region) {
      const api = await connect(fetchFn, credentials);
      const { all, find, subscription } = api;
      const notices: string[] = [];
      let dnsNotice: string | null = null;
      const [locations, zones] = await Promise.all([
        all<Location>(`${subscription}/locations`, VERSION.subscriptions),
        all<Zone>(`${subscription}/providers/Microsoft.Network/dnsZones`, VERSION.dns).catch((): Zone[] => {
          dnsNotice = noDnsList("the DNS zones in your Azure subscription", VENDOR);
          return [];
        }),
      ]);
      const regions = (locations ?? [])
        .filter((l) => l.metadata?.regionType === "Physical")
        .map((l): Choice => ({ value: l.name, label: l.displayName, detail: l.name }))
        .sort((a, b) => a.label.localeCompare(b.label));
      const asked = regions.find((r) => r.value === region);
      let chosen = asked ?? regions.find((r) => r.value === DEFAULT_REGION) ?? regions[0];
      if (!chosen) throw noSuitableRegion(VENDOR);
      let sizes = sizesFrom(await skusIn(api, chosen.value));
      if (sizes.length === 0) {
        const others = (await Promise.all(OTHER_REGIONS.flatMap((value) => regions.filter((r) => r.value === value && r !== chosen)).map(async (r) => ({
          region: r, sizes: sizesFrom(await skusIn(api, r.value).catch((): Sku[] => [])),
        })))).filter((o) => o.sizes.length > 0);
        const closed = `Azure does not let your subscription make servers of a suitable size in ${chosen.label}.`;
        if (others.length === 0) {
          const policies = await find(subscription, VERSION.subscriptions).then((s) => s?.subscriptionPolicies, () => null);
          notices.push(`${closed} The app found no other large region that works either. ${/^FreeTrial/i.test(String(policies?.quotaId ?? ""))
            ? "Your subscription is a free trial, and Azure often closes these sizes to those. To go on, open the subscription in the Azure portal and choose Upgrade subscription, which makes it pay-as-you-go. You keep what is left of the free credit until 30 days after you signed up. Then choose the region here again."
            : "Open a support request in the Azure portal, and ask for access to a region and to the B v2 or D v5 sizes."}`);
        } else if (asked) {
          notices.push(`${closed} These work: ${others.map((o) => o.region.label).join(", ")}.`);
        } else {
          ({ region: chosen, sizes } = others[0]!);
        }
      }
      const picked = chosen.value;
      // A subscription may not allow databases, and most products need none.
      const databases = await databasesIn(api, picked).catch((): Choice[] => []);
      return {
        regions, zones: [], sizes, databases, projects: null, dnsNotice, notices,
        dnsZones: (zones ?? [])
          .filter((z) => z.properties?.zoneType !== "Private")
          .map((z): Choice => ({ value: zoneValue(z), label: z.name, detail: splitZone(zoneValue(z)).group }))
          .sort((a, b) => a.label.localeCompare(b.label)),
        defaults: { region: picked, zone: "", size: (sizes.find((s) => s.value === DEFAULT_SIZE) ?? sizes[0])?.value ?? "" },
      };
    },

    validate: (s) => ({
      ...validateCloud(s),
      ...(s.database?.kind === "managed" && RESERVED.test(s.name) ? { name: "Azure keeps some words for itself, such as microsoft, windows and azure. Choose a name without them." } : {}),
      ...(s.dnsZone === "" ? {} : /^[A-Za-z0-9_.()-]{1,90}\/[a-z0-9.-]+$/.test(s.dnsZone) ? zoneNameError(s.domain, splitZone(s.dnsZone).zone) : { dnsZone: "Choose a zone from the list." }),
    }),

    async prepare({ credentials, record }) {
      const api = await connect(fetchFn, credentials);
      const { find, subscription } = api;
      const { name, region, domain, dnsZone, database } = record.settings;
      const q = encodeURIComponent;
      // Everything goes into this group, so no other name can be taken.
      if (isFresh(record) && (await find(`${subscription}/resourceGroups/${q(name)}`, VERSION.groups)) !== null) throw nameTaken(VENDOR, "resource group", name);

      const skus = await skusIn(api, region);
      if (skus !== null) {
        for (const size of new Set(machinesOf(record).map((m) => m.size))) {
          if (!skus.some((s) => s.name === size)) {
            throw fail(`Azure does not offer the size ${size} to your subscription in this region.`, "Choose another size or another region in the settings.");
          }
        }
        if (isFresh(record)) await checkLimits(api, record, skus);
      }
      if (!record.applied && database?.kind === "managed" && !(await databasesIn(api, region)).some((s) => s.value === database.size)) {
        throw fail("Azure does not offer this database to your subscription in the region you chose.", "Choose another size for the database or another region, or keep the database on the server.");
      }

      if (dnsZone) {
        const { group, zone } = splitZone(dnsZone);
        const path = `${subscription}/resourceGroups/${q(group)}/providers/Microsoft.Network/dnsZones/${q(zone)}`;
        if ((await find(path, VERSION.dns)) === null || !inZone(domain, zone)) {
          throw fail("The chosen DNS zone no longer exists in this Azure subscription.", "Choose another zone in the settings, or choose to add the DNS record yourself.");
        }
        if (mustCheckRecord(record)) {
          const own = domain === zone ? "@" : domain.slice(0, -zone.length - 1);
          const found = await Promise.all(ADDRESS_RECORDS.map((type) => find(`${path}/${type}/${q(own)}`, VERSION.dns)));
          if (found.some((r) => r !== null)) throw recordTaken(domain);
        }
      }
      return {};
    },

    vars: ({ credentials, record, keyPair }, prepared) => ({
      ...cloudVars(record),
      subscription_id: accountOf(credentials).subscriptionId,
      size: record.settings.size,
      ssh_public_key: keyPair.publicKey.trim(),
      dns_zone_name: splitZone(record.settings.dnsZone).zone,
      dns_zone_resource_group: splitZone(record.settings.dnsZone).group,
      ...prepared,
    }),

    env(credentials) {
      const { tenantId, clientId, clientSecret } = accountOf(credentials);
      // Never the sign-in of Azure's own tool, which can be for another account.
      return { ARM_TENANT_ID: tenantId, ARM_CLIENT_ID: clientId, ARM_CLIENT_SECRET: clientSecret, ARM_USE_CLI: "false" };
    },
    secretsOf: (credentials) => [accountOf(credentials).clientSecret],

    async cleanup() {},
    ssh: (record) => sshAt(record, "deployer"),
    resourceLabels: {
      azurerm_resource_group: "Resource group",
      azurerm_linux_virtual_machine: "Server",
      azurerm_managed_disk: "Documents disk",
      azurerm_virtual_machine_data_disk_attachment: "Documents disk connection",
      azurerm_public_ip: "Fixed address",
      azurerm_network_security_group: "Firewall",
      azurerm_application_security_group: "Group of servers that may use the database",
      azurerm_virtual_network: "Network",
      azurerm_subnet: "Network section",
      azurerm_network_interface: "Network connection",
      azurerm_network_interface_security_group_association: "Firewall connection",
      azurerm_network_interface_application_security_group_association: "Group of servers that may use the database",
      azurerm_dns_a_record: "DNS record",
      azurerm_postgresql_flexible_server: "Database",
      azurerm_postgresql_flexible_server_database: "Database",
      azurerm_postgresql_flexible_server_configuration: "Database settings",
      azurerm_private_dns_zone: "Private name of the database",
      azurerm_private_dns_zone_virtual_network_link: "Private name of the database",
      terraform_data: "Password of the database",
    },
    pricingUrl: "https://azure.microsoft.com/pricing/details/virtual-machines/linux/",
    bootLogCommand: `sudo -n tail -n ${BOOT_LINES} /var/log/cloud-init-output.log`,
  };
}
