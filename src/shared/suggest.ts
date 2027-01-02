// What the answers about the use of a product lead to. Pure: the page that asks, the forms and the record of a new deployment all go by it.
//
// Where the numbers come from (read in January 2027):
// - Documenso names 2 processors and 2 GB for production. So the smallest server a product can be built on is enough for a few people.
// - GitLab plans 20 requests a second for 1,000 people, and one server with backups up to 2,000. It also warns that the load from AI
//   doesn't follow the number of people, so agents are asked about by themselves.
// - Where the makers of such products change their advice: Mattermost at 1,000 and 2,000 people, OpenProject at 200, 500 and 1,500, Jira at 100, 500
//   and 2,000, ownCloud at 150 (several servers from there on), GitHub at 1,000 and 3,000. So 200 and 500 are limits here, and the last
//   answer fits up to about 2,000.
// - What they ask for differs a lot. For 500 people: Mattermost 1 processor and 2 GB, OpenProject 8 and 8 GB, Jira 4 and more than 8 GB. For 1,500 to
//   2,000: 2 and 4 GB, 16 and 16 GB, 8 or more and more than 16 GB. These numbers go by the heavier ones.
// - OpenProject gives a database 2 processors and 8 GB for each 500 people.
// - A new AWS account may run 5 processors at once. So 4 is the most before the last answer.
// - DigitalOcean and AWS mean their shared processors for low to medium use with short bursts, and DigitalOcean other ones for steady work.
// The steps between these are our own judgement.
import type { Choice, DeploymentSettings, ProductInfo, TargetId, Usage } from "./contract";
import { hasDataServer, MANAGED_DATABASE, MANAGED_STORAGE } from "./data-services";

/** A part of ProductInfo, so that the main process can ask before there is a view. */
export type Needs = Pick<ProductInfo, "memoryGb" | "database" | "storage">;

export interface Suggestion {
  memoryGb: number;
  cpus: number;
  /** A processor that is not shared, for work that never pauses. */
  steady: boolean;
  diskGb: number;
  database: "here" | "machine" | "managed";
  databaseMemoryGb: number;
  storage: "here" | "managed";
}

const MEMORY: Record<Usage["people"], number> = { one: 2, few: 2, team: 4, company: 8, midsize: 16, large: 32 };
const CPUS: Record<Usage["people"], number> = { one: 1, few: 1, team: 2, company: 4, midsize: 4, large: 8 };
const DATABASE_MEMORY: Record<Usage["people"], number> = { one: 1, few: 1, team: 1, company: 4, midsize: 8, large: 16 };
const DISK: Record<Usage["people"], Record<Usage["files"], number>> = {
  one: { few: 20, many: 50 }, few: { few: 20, many: 50 }, team: { few: 20, many: 100 }, company: { few: 50, many: 250 },
  midsize: { few: 100, many: 500 }, large: { few: 200, many: 1000 },
};

/** More than 200 people. */
const isBig = ({ people }: Usage): boolean => people === "midsize" || people === "large";
export const isOrganization = (usage: Usage): boolean => usage.people === "company" || isBig(usage);

/** What somebody has costs nothing new, or is at least on a bill they know. */
export const suggestTarget = ({ has }: Usage): TargetId => (has === "none" ? "digitalocean" : has);

export function suggest(usage: Usage, { memoryGb, database, storage }: Needs, target: TargetId): Suggestion {
  const { people, agents, loss, files } = usage;
  const trial = loss === "trial";
  const load = Math.max(MEMORY[people], { none: 0, some: 4, many: 8 }[agents]);
  const organization = isOrganization(usage);
  // One person is better off with one thing to look after. Moving the data later takes the product offline, so an organization starts with the safer place.
  const managedDatabase = !trial && people !== "one" && (organization || loss === "critical") && Boolean(database?.engines.includes("postgres")) && MANAGED_DATABASE[target] !== null;
  // Without a managed one, a second server takes the load off the first. It is one more thing to look after, so only for much use.
  const ownMachine = !trial && organization && (isBig(usage) || agents === "many") && Boolean(database?.engines.length) && hasDataServer(target);
  const managedStorage = !trial && people !== "one" && (organization || (loss === "critical" && files === "many")) && storage !== null && MANAGED_STORAGE[target] !== null;
  return {
    memoryGb: Math.max(trial ? Math.min(load, 4) : load, memoryGb),
    cpus: trial ? Math.min(CPUS[people], 2) : CPUS[people],
    steady: (agents === "many" || isBig(usage)) && !trial,
    diskGb: trial ? 20 : DISK[people][managedStorage ? "few" : files],
    database: managedDatabase ? "managed" : ownMachine ? "machine" : "here",
    databaseMemoryGb: Math.max(DATABASE_MEMORY[people], agents === "many" ? 2 : 1),
    storage: managedStorage ? "managed" : "here",
  };
}

/** What a new deployment starts with. The sizes follow with the lists of the account. */
export function startingWith(usage: Usage, needs: Needs, target: TargetId): Pick<DeploymentSettings, "diskGb" | "database" | "storage"> {
  const { diskGb, database, storage } = suggest(usage, needs, target);
  return {
    diskGb, storage: storage === "managed" ? { kind: "managed" } : null,
    database: database === "managed" ? { kind: "managed", size: "" }
      : database === "machine" ? { kind: "machine", engine: needs.database!.engines[0]!, size: "", diskGb: DISK[usage.people].few } : null,
  };
}

/** The first that is big enough, as the lists start with the cheapest, or else the biggest. Memory counts before processors. */
export function pickSize(sizes: Choice[], { memoryGb, cpus = 1, steady = false }: { memoryGb: number; cpus?: number; steady?: boolean }): string | undefined {
  // Providers round, so 4 GB can read a little lower.
  const enough = sizes.filter((s) => s.memoryMb === undefined || s.memoryMb >= memoryGb * 1000);
  const most = Math.max(...sizes.map((s) => s.memoryMb ?? 0));
  const quick = enough.filter((s) => s.vcpus === undefined || s.vcpus >= cpus);
  const fitting = quick.length > 0 ? quick : enough.length > 0 ? enough : sizes.filter((s) => s.memoryMb === most);
  return ((steady && fitting.find((s) => s.steady)) || fitting[0])?.value;
}
