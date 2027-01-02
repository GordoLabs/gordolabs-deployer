// Where the database and the files of a product that runs can go. Asked by the page that offers the places and by the main process.
import type { DatabaseEngine, DatabaseSettings, ProductInfo, StorageSettings } from "./contract";
import { ENGINES } from "./data-services";

type About = Pick<ProductInfo, "name" | "database" | "storage">;
export interface Places { database: DatabaseSettings | null; storage: StorageSettings | null }
/** What has to be copied for a change of place. */
export interface Moving { database: boolean; files: boolean }

const placeOf = (place: DatabaseSettings | StorageSettings | null): string =>
  (place === null ? "" : "engine" in place ? `${place.kind} ${place.engine} ${"from" in place ? place.from : ""}` : place.kind);
/** Other details, such as the host of a database that the user has, are not another place: whoever changes those has moved it. */
export const isSamePlace = (a: DatabaseSettings | StorageSettings | null, b: DatabaseSettings | StorageSettings | null): boolean => placeOf(a) === placeOf(b);

/** null: nothing moves. */
export function movingTo(now: Places, next: Places): Moving | null {
  const moving = { database: !isSamePlace(now.database, next.database), files: !isSamePlace(now.storage, next.storage) };
  return moving.database || moving.files ? moving : null;
}

/** What a database outside is, or the product's own (always PostgreSQL). null: nobody can say. */
const engineAt = ({ database }: About, place: DatabaseSettings | null): DatabaseEngine | null =>
  (place === null ? (database?.own ? "postgres" : null) : "engine" in place ? place.engine : place.kind === "managed" ? "postgres" : null);

const byHand = (name: string): string => `The app can't do this for ${name}. To change it all the same, set up a new deployment and bring the data over the way its makers describe.`;

/** Why the database can't go there, or null. */
export function databaseProblem(about: About, now: DatabaseSettings | null, next: DatabaseSettings | null): string | null {
  if (isSamePlace(now, next)) return null;
  if (now?.kind === "dynamodb" || next?.kind === "dynamodb") return "The app can't copy anything into or out of Amazon DynamoDB.";
  const [from, to] = [engineAt(about, now), engineAt(about, next)];
  if (from === null || to === null) return `This version of ${about.name} does not say how its own database can be copied. ${byHand(about.name)}`;
  return from === to ? null : `The data is in ${ENGINES[from].name} now, and the app can't turn that into ${ENGINES[to].name}.`;
}

/** The same for the files. */
export function filesProblem({ name, storage }: About, now: StorageSettings | null, next: StorageSettings | null): string | null {
  if (isSamePlace(now, next) || (now !== null && next !== null) || storage?.moves === "both" || (next !== null && storage?.moves === "away")) return null;
  return storage?.moves === "away"
    ? `${name} can't bring files back from a storage elsewhere. ${byHand(name)}`
    : `This version of ${name} does not say where its files are on the server. ${byHand(name)}`;
}
