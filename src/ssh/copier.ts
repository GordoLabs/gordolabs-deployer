// Copies the data of a product off its server into one .tar.gz, and out of one onto another server. The work is done by
// scripts that the server reads from its standard input, so that no password shows among its processes.
import { Readable } from "node:stream";
import { foldersOf, sentence, type Product } from "../products";
import type { DatabaseEngine } from "../shared/contract";
import { DeployError, type Copier, type ExecResult, type Ssh, type SshTarget } from "../shared/internal";
import { displayLines } from "./boot-log";
import { quote, rootSh } from "./shell";

/** A large copy over a slow line. A connection that is lost is noticed within a minute, whatever this says. */
const LIMIT = 24 * 60 * 60_000;
/** On the data disk, which has the most room. */
const WORK = ".deployer-backup";
const STOPPED = "deployer-backup: not running";
/** The same versions as on a data server (terraform/modules/data-server/files). */
const IMAGES: Record<DatabaseEngine, string> = { postgres: "postgres:17-alpine", mysql: "mysql:8.4", mongodb: "mongo:8.0" };
const RCLONE = "rclone/rclone:1@sha256:62dae32d3bf7a5d665b6bdb184ae8a154f94a4ef3481de0172d9f25768166134";

const settingsFile = (product: Product): string => (product.install.compose === undefined ? "draftmesh.env" : "product.env");

/** The values that a product's settings were filled with, read back from the settings. Each that comes alone or in a longer text counts. */
export function unfill(templates: Record<string, string>, settings: Record<string, string>): Record<string, string> {
  const values: Record<string, string> = {};
  for (const [name, template] of Object.entries(templates)) {
    const value = settings[name];
    if (value === undefined) continue;
    const seen = new Set<string>();
    const pattern = template.split(/(\{\w+\})/).map((part) => {
      const key = /^\{(\w+)\}$/.exec(part)?.[1];
      if (!key) return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      if (seen.has(key)) return `\\k<${key}>`;
      seen.add(key);
      return `(?<${key}>${key === "port" ? "\\d+" : key === "sslmode" || key === "tls" ? "[a-z]+" : ".+?"})`;
    }).join("");
    Object.assign(values, new RegExp(`^${pattern}$`).exec(value)?.groups);
  }
  if (values.url && URL.canParse(values.url)) {
    const { hostname, port, username, password, pathname } = new URL(values.url);
    const part = (text: string): string => decodeURIComponent(text);
    return { host: hostname, port, username: part(username), password: part(password), name: part(pathname.slice(1)), ...values };
  }
  return values;
}

export const readSettings = (text: string): Record<string, string> =>
  Object.fromEntries([...text.matchAll(/^([A-Za-z_][A-Za-z0-9_]*)='(.*)'\r?$/gm)].map((m) => [m[1]!, m[2]!]));

/** A file in the work folder, written by the script. */
const file = (name: string, content: string): string => `echo '${Buffer.from(content).toString("base64")}' | base64 -d > "$work/${name}"`;
/** Runs a script of the work folder in a container that only lives for it. */
const inside = (image: string, script: string, out = ""): string =>
  `docker run --rm --network host --env-file "$work/tool.env" -v "$work:/work" --entrypoint sh ${image} /work/${script} </dev/null${out}`;

const MYSQL = 'mysql -h "$HOST" -P "$PORT" -u "$LOGIN" --ssl-mode=REQUIRED';
const DUMP: Record<DatabaseEngine, string> = {
  postgres: "exec pg_dump -Fc --no-owner --no-acl",
  // Without the name of the user who made a view or a trigger, who is another one in the new database.
  mysql: `set -eo pipefail
mysqldump -h "$HOST" -P "$PORT" -u "$LOGIN" --ssl-mode=REQUIRED --single-transaction --routines --triggers --no-tablespaces --set-gtid-purged=OFF "$DATABASE" |
  sed -E '/^(\\/\\*!|CREATE )/s/DEFINER=\`[^\`]*\`@\`[^\`]*\`//g'`,
  mongodb: 'exec mongodump --quiet --config=/work/mongo.yaml --db="$DATABASE" --archive',
};
const LOAD: Record<DatabaseEngine, string> = {
  postgres: `set -e
psql -q -v ON_ERROR_STOP=1 <<'SQL'
SET client_min_messages = warning;
DO $$ DECLARE s text; BEGIN
  FOR s IN SELECT nspname FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema' LOOP EXECUTE format('DROP SCHEMA %I CASCADE', s); END LOOP;
END $$;
CREATE SCHEMA public;
GRANT USAGE ON SCHEMA public TO PUBLIC;
SQL
pg_restore -d "$PGDATABASE" --no-owner --no-acl --exit-on-error --single-transaction /work/database.dump`,
  mysql: `set -eo pipefail
{
  echo 'SET FOREIGN_KEY_CHECKS=0;'
  ${MYSQL} -N -e "SELECT CONCAT('DROP ', IF(TABLE_TYPE = 'VIEW', 'VIEW', 'TABLE'), ' IF EXISTS \\\`', TABLE_NAME, '\\\`;') FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()" "$DATABASE"
} > /work/empty.sql
${MYSQL} "$DATABASE" < /work/empty.sql
${MYSQL} "$DATABASE" < /work/database.dump`,
  mongodb: `set -e
mongosh --quiet --nodb /work/empty.js
exec mongorestore --quiet --config=/work/mongo.yaml --archive=/work/database.dump --nsFrom='$db$.$collection$' --nsTo="$DATABASE"'.$collection$'`,
};
const EMPTY_MONGO = 'const db = connect(process.env.URI); db.getCollectionInfos().filter((c) => !c.name.startsWith("system.")).forEach((c) => db.getCollection(c.name).drop());';

type Values = Record<string, string>;
interface Places { database: Values | null; storage: Values | null }

/** One line of a file for `docker run --env-file`. */
const envFile = (values: Values): string => Object.entries(values).map(([name, value]) => `${name}=${value}\n`).join("");

// A name in the address would keep mongorestore from taking up a database that had another name.
function databaseFiles(engine: DatabaseEngine, { host, port, name, username, password }: Values, script: string): string[] {
  const uri = `mongodb://${encodeURIComponent(username!)}:${encodeURIComponent(password!)}@${host}:${port}/${encodeURIComponent(name!)}`;
  const env: Record<DatabaseEngine, Values> = {
    postgres: { PGHOST: host!, PGPORT: port!, PGDATABASE: name!, PGUSER: username!, PGPASSWORD: password!, PGSSLMODE: "require" },
    mysql: { HOST: host!, PORT: port!, DATABASE: name!, LOGIN: username!, MYSQL_PWD: password! },
    mongodb: { URI: uri, DATABASE: name! },
  };
  return [
    file("tool.env", envFile(env[engine])), file("tool.sh", script),
    ...(engine === "mongodb" ? [file("mongo.yaml", `uri: ${JSON.stringify(uri.replace(/\/([^/]*)$/, "/?authSource=$1"))}\n`), file("empty.js", EMPTY_MONGO)] : []),
  ];
}

/** Each signs its requests a little differently, and rclone has to know whose way it is. */
const providerOf = (endpoint = ""): string => (/\.amazonaws\.com$/.test(endpoint) ? "AWS" : /^(https:\/\/)?storage\.googleapis\.com$/.test(endpoint) ? "GCS" : "Other");

const bucketFiles = ({ endpoint, region, bucket, accessKeyId, secretAccessKey, pathStyle }: Values, script: string): string[] => [
  file("tool.env", envFile({
    RCLONE_CONFIG_S3_TYPE: "s3", RCLONE_CONFIG_S3_PROVIDER: providerOf(endpoint), RCLONE_CONFIG_S3_ENDPOINT: endpoint ?? "", RCLONE_CONFIG_S3_REGION: region ?? "",
    RCLONE_CONFIG_S3_ACCESS_KEY_ID: accessKeyId!, RCLONE_CONFIG_S3_SECRET_ACCESS_KEY: secretAccessKey!, RCLONE_CONFIG_S3_FORCE_PATH_STYLE: pathStyle ?? "true", RCLONE_CONFIG_S3_NO_CHECK_BUCKET: "true", BUCKET: bucket!,
  })),
  file("tool.sh", script),
];

/** Read whole before it runs, because the programs in it could take the rest of it for their input. */
const whole = (lines: string[]): string => `main() {\n${lines.join("\n")}\n}\nmain </dev/null\nexit\n`;

const head = (product: Product): string[] => [
  "set -Eeuo pipefail", "umask 077", "export LC_ALL=C",
  `cd ${foldersOf(product).install}`, `data=${foldersOf(product).data}`, `work="$data/${WORK}"`,
];

export function backupScript(product: Product, header: string, engine: DatabaseEngine | null, { database, storage }: Places, keepStopped: boolean): string {
  return whole([
    ...head(product),
    "exec 3>&1 1>&2",
    // Also when the connection is lost: the copy then ends with a broken pipe.
    "finish() {", "  code=$?", "  trap - EXIT", "  trap '' HUP INT TERM PIPE", '  rm -rf "$work"',
    `  if [ "$code" != 0 ]${keepStopped ? "" : " || true"}; then docker compose up -d >/dev/null 2>&1 || echo "${STOPPED}" || true; fi`,
    '  exit "$code"', "}",
    "trap finish EXIT", "trap 'exit 1' HUP INT TERM PIPE",
    'rm -rf "$work"', 'mkdir "$work"', file("backup.json", header),
    "docker compose stop -t 120", "parts=(backup.json)",
    ...(engine && database ? [...databaseFiles(engine, database, DUMP[engine]), inside(IMAGES[engine], "tool.sh", ' > "$work/database.dump"'), "parts+=(database.dump)"] : []),
    ...(storage ? [...bucketFiles(storage, 'exec rclone copy "s3:$BUCKET" /work/files'), 'mkdir "$work/files"', inside(RCLONE, "tool.sh"), "parts+=(files)"] : []),
    // The certificates stay: the next server gets its own. S: what a link leads to keeps its name.
    `tar -cz --numeric-owner --anchored --exclude=./${WORK} --exclude=./caddy --exclude=./lost+found --transform='s,^\\./,data/,S' --transform='s,^\\.$,data,S' -C "$work" "\${parts[@]}" -C "$data" . >&3`,
  ]);
}

export function restoreScript(product: Product, engine: DatabaseEngine | null, { database, storage }: Places): string {
  return whole([
    ...head(product),
    "exec 1>&2",
    '[ -f "$work/backup.json" ] && [ -d "$work/data" ]',
    "docker compose down -t 120",
    ...(engine && database ? [...databaseFiles(engine, database, LOAD[engine]), inside(IMAGES[engine], "tool.sh")] : []),
    ...(storage ? [...bucketFiles(storage, 'exec rclone sync /work/files "s3:$BUCKET"'), inside(RCLONE, "tool.sh")] : []),
    `find "$data" -mindepth 1 -maxdepth 1 ! -name ${WORK} ! -name caddy ! -name lost+found -exec rm -rf {} +`,
    'find "$work/data" -mindepth 1 -maxdepth 1 ! -name caddy -exec mv -t "$data" {} +',
    'chown --reference="$work/data" "$data"', 'chmod --reference="$work/data" "$data"',
    'rm -rf "$work"',
  ]);
}

const detailOf = ({ stderr }: ExecResult, secrets: string[]): string =>
  secrets.reduce((text, secret) => text.replaceAll(secret, "…"), displayLines(stderr).slice(-12).join("\n")).slice(-2000);

export function createCopier(ssh: Ssh): Copier {
  /** How the server reaches what is not in its data folder. It was told when it was set up. */
  async function placesOf(target: SshTarget, product: Product, { database: engine, files }: { database: DatabaseEngine | null; files: boolean }, signal: AbortSignal): Promise<Places> {
    if (!engine && !files) return { database: null, storage: null };
    const { code, stdout } = await ssh.exec(target, rootSh(`$S cat ${foldersOf(product).install}/${settingsFile(product)}`), { signal });
    const settings = code === 0 ? readSettings(stdout) : {};
    const whole = (values: Values, needed: string[], what: string): Values => {
      if (needed.every((name) => values[name])) return values;
      throw new DeployError({ title: `The app could not find out how ${product.name} reaches its ${what}.`, hint: "Nothing was changed. Install an update for this server first, then try again." });
    };
    return {
      database: engine && whole(unfill(product.database?.env ?? {}, settings), ["host", "port", "name", "username", "password"], "database"),
      storage: files ? whole(unfill(product.storage?.env ?? {}, settings), ["bucket", "accessKeyId", "secretAccessKey"], "files") : null,
    };
  }
  const secretsOf = ({ database, storage }: Places): string[] => [database?.password, database?.url, storage?.secretAccessKey].filter((s): s is string => Boolean(s));
  const script = (text: string): Readable => Readable.from([Buffer.from(text)]);
  const BASH = rootSh("$S bash -s");

  return {
    async backUp({ ssh: target, product, contents, keepStopped, out, signal }) {
      const places = await placesOf(target, product, contents, signal);
      const result = await ssh.exec(target, BASH, {
        input: script(backupScript(product, `${JSON.stringify(contents)}\n`, contents.database, places, keepStopped)), output: out, signal, timeoutMs: LIMIT,
      });
      const running = !keepStopped || result.code !== 0 ? !result.stderr.includes(STOPPED) : false;
      return {
        running,
        problem: result.code === 0 ? null : new DeployError({
          title: `The data of ${product.name} could not be copied.`,
          hint: `${running ? `${sentence(product.name)} runs again as before.` : "The app starts it again now."} The disk of the server may be full, or the server may not reach the internet.`,
          detail: detailOf(result, secretsOf(places)),
        }),
      };
    },

    async restore({ ssh: target, product, contents, source, signal }) {
      const places = await placesOf(target, product, contents, signal);
      const fail = (result: ExecResult): DeployError => new DeployError({
        title: "The data could not be put back.", hint: "The backup is still here and unchanged. Check that the disk of the new server is large enough, then try again.", detail: detailOf(result, secretsOf(places)),
      });
      const work = quote(`${foldersOf(product).data}/${WORK}`);
      const sent = await ssh.exec(target, rootSh(`$S sh -c ${quote(`umask 077; rm -rf ${work} && mkdir ${work} && tar -xzpf - --numeric-owner -C ${work}`)}`), { input: source, signal, timeoutMs: LIMIT });
      if (sent.code !== 0) throw fail(sent);
      const done = await ssh.exec(target, BASH, { input: script(restoreScript(product, contents.database, places)), signal, timeoutMs: LIMIT });
      if (done.code !== 0) throw fail(done);
    },
  };
}
