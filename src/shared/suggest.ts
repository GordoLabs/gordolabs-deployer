// What the answers about the use of a product lead to. Pure: the page that asks, the forms and the record of a new deployment all go by it.
//
// Where the numbers come from (read in January 2027):
// - Documenso names 2 processors and 2 GB for production. So the smallest server a product can be built on is enough for a few people.
// - GitLab plans 20 requests a second for 1,000 people, and one server with backups up to 2,000. It also warns that the load from AI
//   doesn't follow the number of people, so agents are asked about by themselves.
// - DigitalOcean and AWS mean their shared processors for low to medium use with short bursts, and DigitalOcean other ones for steady work.
// The steps between these are our own judgement.
import type { Choice, DeploymentSettings, ProductInfo, TargetId, Usage } from "./contract";
import { hasDataServer, MANAGED_DATABASE, MANAGED_STORAGE } from "./data-services";

/** A part of ProductInfo, so that the main process can ask before there is a view. */
export type Needs = Pick<ProductInfo, "memoryGb" | "database" | "storage">;

export interface Suggestion {
  memoryGb: number;
  /** A processor that is not shared, for work that never pauses. */
  steady: boolean;
  diskGb: number;
  database: "here" | "machine" | "managed";
  databaseMemoryGb: number;
  storage: "here" | "managed";
}

const MEMORY: Record<Usage["people"], number> = { one: 2, few: 2, team: 4, company: 8, large: 16 };
const DISK: Record<Usage["people"], Record<Usage["files"], number>> = {
  one: { few: 20, many: 50 }, few: { few: 20, many: 50 }, team: { few: 20, many: 100 }, company: { few: 50, many: 250 }, large: { few: 100, many: 500 },
};

export const isOrganization = ({ people }: Usage): boolean => people === "company" || people === "large";

/** What somebody has costs nothing new, or is at least on a bill they know. */
export const suggestTarget = ({ has }: Usage): TargetId => (has === "none" ? "digitalocean" : has);

export function suggest(usage: Usage, { memoryGb, database, storage }: Needs, target: TargetId): Suggestion {
  const { people, agents, loss, files } = usage;
  const trial = loss === "trial";
  const load = Math.max(MEMORY[people], { none: 0, some: 4, many: 8 }[agents]);
  const big = isOrganization(usage);
  // One person is better off with one thing to look after. Nothing moves the data later, so an organization starts with the safer place.
  const managedDatabase = !trial && people !== "one" && (big || loss === "critical") && Boolean(database?.engines.includes("postgres")) && MANAGED_DATABASE[target] !== null;
  // Without a managed one, a second server takes the load off the first. It is one more thing to look after, so only for much use.
  const ownMachine = !trial && big && (people === "large" || agents === "many") && database !== null && hasDataServer(target);
  const managedStorage = !trial && people !== "one" && (big || (loss === "critical" && files === "many")) && storage !== null && MANAGED_STORAGE[target] !== null;
  return {
    memoryGb: Math.max(trial ? Math.min(load, 4) : load, memoryGb),
    steady: agents === "many" && !trial,
    diskGb: trial ? 20 : DISK[people][managedStorage ? "few" : files],
    database: managedDatabase ? "managed" : ownMachine ? "machine" : "here",
    databaseMemoryGb: people === "large" ? 4 : big || agents === "many" ? 2 : 1,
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

/** The first that is big enough, as the lists start with the cheapest, or else the biggest. */
export function pickSize(sizes: Choice[], memoryGb: number, steady = false): string | undefined {
  // Providers round, so 4 GB can read a little lower.
  const enough = sizes.filter((s) => s.memoryMb === undefined || s.memoryMb >= memoryGb * 1000);
  const most = Math.max(...sizes.map((s) => s.memoryMb ?? 0));
  const fitting = enough.length > 0 ? enough : sizes.filter((s) => s.memoryMb === most);
  return ((steady && fitting.find((s) => s.steady)) || fitting[0])?.value;
}
