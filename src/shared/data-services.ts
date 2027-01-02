// Databases and file storage that are not on a product's own server.
import type { DatabaseEngine, DatabaseSettings, StorageSettings, TargetId } from "./contract";

export const ENGINES: Record<DatabaseEngine, { name: string; port: number }> = {
  postgres: { name: "PostgreSQL", port: 5432 },
  mysql: { name: "MySQL", port: 3306 },
  mongodb: { name: "MongoDB", port: 27017 },
};

/** What the clouds run for us. Always PostgreSQL. null: the app can't make one there. */
export const MANAGED_DATABASE: Record<TargetId, string | null> = { digitalocean: "DigitalOcean Managed PostgreSQL", aws: "Amazon RDS for PostgreSQL", azure: "Azure Database for PostgreSQL", gcp: "Google Cloud SQL for PostgreSQL", server: null };
/** How many other products fit on one data server, as in terraform/modules/data-server. */
export const DATA_SHARES = 15;
/** The database that a product has on the data server of another one. */
export const sharedDatabase = (engine: DatabaseEngine, { host, port, slot }: { host: string; port: number; slot: number }): Extract<DatabaseSettings, { kind: "own" }> =>
  ({ kind: "own", engine, host, port, name: `share${slot}`, username: `share${slot}`, tls: engine !== "mongodb" });
/** Of a database on a server of its own. */
export const DATA_SERVER_DISK_GB = 20;
/** Where the app can make such a server. */
export const hasDataServer = (target: TargetId): boolean => target !== "server";
export const MANAGED_STORAGE: Record<TargetId, string | null> = { digitalocean: null, aws: "Amazon S3", azure: null, gcp: "Google Cloud Storage", server: null };

/** The one a saved password belongs to. "" when the app needs none. */
export const databaseAccount = (database: DatabaseSettings | null): string =>
  database?.kind === "own" ? `${database.engine} ${database.host}:${database.port} ${database.username}` : "";
export const storageAccount = (storage: StorageSettings | null): string => (storage?.kind === "own" ? `${storage.endpoint} ${storage.accessKeyId}` : "");

/** The values a product's settings are filled with. terraform/aws and terraform/digitalocean have the same names. Holds the password. */
export function databaseValues({ engine, host, port, name, username, tls }: Extract<DatabaseSettings, { kind: "own" }>, password: string | undefined): Record<string, string | undefined> {
  const q = encodeURIComponent;
  return {
    engine, host, port: String(port), name, username, password, tls: String(tls), sslmode: tls ? "require" : "disable",
    url: password && `${engine}://${q(username)}:${q(password)}@${host}:${port}/${q(name)}`,
  };
}

export const storageValues = ({ endpoint, region, bucket, accessKeyId }: Extract<StorageSettings, { kind: "own" }>, secretAccessKey: string | undefined): Record<string, string | undefined> => ({
  endpoint, region, bucket, accessKeyId, secretAccessKey,
  // Amazon puts the bucket in the host name. Others seldom have a certificate for that.
  pathStyle: String(!/\.amazonaws\.com$/.test(endpoint)),
});
