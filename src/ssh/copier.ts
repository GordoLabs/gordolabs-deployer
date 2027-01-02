// Copies the data of a product off its server into one .tar.gz, and out of one onto another server. The work is done by
// scripts that the server reads from its standard input, so that no password shows among its processes.
import { Readable } from "node:stream";
import { foldersOf, sentence, type OwnDatabase, type Product } from "../products";
import type { DatabaseEngine, DatabaseSettings } from "../shared/contract";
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

const MYSQL = 'mysql -h "$HOST" -P "$PORT" -u "$LOGIN" --ssl-mode="$TLS"';
const DUMP: Record<DatabaseEngine, string> = {
  postgres: "exec pg_dump -Fc --no-owner --no-acl",
  // Without the name of the user who made a view or a trigger, who is another one in the new database.
  mysql: `set -eo pipefail
mysqldump -h "$HOST" -P "$PORT" -u "$LOGIN" --ssl-mode="$TLS" --single-transaction --routines --triggers --no-tablespaces --set-gtid-purged=OFF "$DATABASE" |
  sed -E '/^(\\/\\*!|CREATE )/s/DEFINER=\`[^\`]*\`@\`[^\`]*\`//g'`,
  mongodb: 'exec mongodump --quiet --config=/work/mongo.yaml --db="$DATABASE" --archive',
};
const EMPTY_POSTGRES = `SET client_min_messages = warning;
DO $$ DECLARE s text; BEGIN
  FOR s IN SELECT nspname FROM pg_namespace WHERE nspname !~ '^pg_' AND nspname <> 'information_schema' LOOP EXECUTE format('DROP SCHEMA %I CASCADE', s); END LOOP;
END $$;
CREATE SCHEMA public;
GRANT USAGE ON SCHEMA public TO PUBLIC;`;
const LOAD: Record<DatabaseEngine, string> = {
  postgres: `set -e
psql -q -v ON_ERROR_STOP=1 <<'SQL'
${EMPTY_POSTGRES}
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

/** How tryPlaces() tells what it found. */
const TRIED = "deployer-try:";
/** Looks for tables first, and does then what LOAD does, without leaving a trace. */
const TRY: Record<DatabaseEngine, string> = {
  postgres: `set -e
n="$(psql -At -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind IN ('r', 'p') AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'")"
[ "$n" = 0 ] || { echo "${TRIED} database used" >&2; exit 1; }
psql -q -v ON_ERROR_STOP=1 <<'SQL' || { echo "${TRIED} database rights" >&2; exit 1; }
BEGIN;
${EMPTY_POSTGRES}
CREATE TABLE deployer_try (id int);
ROLLBACK;
SQL`,
  mysql: `set -e
n="$(${MYSQL} -N -e "SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()" "$DATABASE")"
[ "$n" = 0 ] || { echo "${TRIED} database used" >&2; exit 1; }
${MYSQL} -e "CREATE TABLE deployer_try (id int); DROP TABLE deployer_try" "$DATABASE" || { echo "${TRIED} database rights" >&2; exit 1; }`,
  mongodb: `set -e
exec mongosh --quiet --nodb /work/try.js`,
};
const TRY_MONGO = `const db = connect(process.env.URI);
if (db.getCollectionNames().some((name) => !name.startsWith("system."))) { console.error("${TRIED} database used"); quit(1); }
try { db.deployer_try.insertOne({}); db.deployer_try.drop(); } catch (error) { console.error(String(error)); console.error("${TRIED} database rights"); quit(1); }`;
const TRY_BUCKET = `set -e
n="$(rclone lsf --max-depth 1 "s3:$BUCKET" | head -n 1)"
[ -z "$n" ] || { echo "${TRIED} files used" >&2; exit 1; }
{ echo ok | rclone rcat "s3:$BUCKET/deployer-try" && rclone deletefile "s3:$BUCKET/deployer-try"; } || { echo "${TRIED} files rights" >&2; exit 1; }`;

type Values = Record<string, string>;
interface Places { database: Values | null; storage: Values | null }
/** The product's own database, in its container. The image has the name, the user and the password in its environment. */
const ownDatabase = (service: string, command: string): string =>
  `docker compose exec -T ${service} sh -c 'export PGHOST=127.0.0.1 PGUSER="\${POSTGRES_USER:-postgres}" PGPASSWORD="$POSTGRES_PASSWORD"; export PGDATABASE="\${POSTGRES_DB:-$PGUSER}"; ${command}'`;

/** One line of a file for `docker run --env-file`. */
const envFile = (values: Values): string => Object.entries(values).map(([name, value]) => `${name}=${value}\n`).join("");

// A name in the address would keep mongorestore from taking up a database that had another name.
function databaseFiles(engine: DatabaseEngine, { host, port, name, username, password, tls }: Values, script: string): string[] {
  const at = `mongodb://${encodeURIComponent(username!)}:${encodeURIComponent(password!)}@${host}:${port}/`;
  const encrypted = tls === "true" ? "tls=true&tlsAllowInvalidCertificates=true" : "";
  const env: Record<DatabaseEngine, Values> = {
    postgres: { PGHOST: host!, PGPORT: port!, PGDATABASE: name!, PGUSER: username!, PGPASSWORD: password!, PGSSLMODE: "require" },
    mysql: { HOST: host!, PORT: port!, DATABASE: name!, LOGIN: username!, MYSQL_PWD: password!, TLS: "REQUIRED" },
    mongodb: { URI: `${at}${encodeURIComponent(name!)}${encrypted && `?${encrypted}`}`, DATABASE: name! },
  };
  // Of the user's own, one may have no encryption.
  if (tls === "false") Object.assign(env.postgres, { PGSSLMODE: "disable" }), Object.assign(env.mysql, { TLS: "DISABLED" });
  return [
    file("tool.env", envFile(env[engine])), file("tool.sh", script),
    ...(engine === "mongodb" ? [file("mongo.yaml", `uri: ${JSON.stringify(`${at}?authSource=${encodeURIComponent(name!)}${encrypted && `&${encrypted}`}`)}\n`), file("empty.js", EMPTY_MONGO), file("try.js", TRY_MONGO)] : []),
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

/** What a move adds. `own`: the database on the server is copied too. `home`: where the folders of the bucket will be on the server. */
interface ForMove { own: OwnDatabase | null; home: Record<string, string> | null }

export function backupScript(product: Product, header: string, engine: DatabaseEngine | null, { database, storage }: Places, keepStopped: boolean, { own, home }: ForMove = { own: null, home: null }): string {
  return whole([
    ...head(product),
    "exec 3>&1 1>&2",
    // Also when the connection is lost: the copy then ends with a broken pipe.
    "finish() {", "  code=$?", "  trap - EXIT", "  trap '' HUP INT TERM PIPE", '  rm -rf "$work"',
    `  if [ "$code" != 0 ]${keepStopped ? "" : " || true"}; then docker compose up -d >/dev/null 2>&1 || echo "${STOPPED}" || true; fi`,
    '  exit "$code"', "}",
    "trap finish EXIT", "trap 'exit 1' HUP INT TERM PIPE",
    'rm -rf "$work"', 'mkdir "$work"', file("backup.json", header),
    // Before the database stops as well. What uses it has stopped by then, or the copy would not be whole.
    ...(own ? [
      `docker compose stop -t 120 $(docker compose config --services | grep -vxF ${own.service})`, `docker compose up -d --wait ${own.service}`,
      ownDatabase(own.service, "exec pg_dump -Fc --no-owner --no-acl") + ' > "$work/database.dump"',
    ] : []),
    "docker compose stop -t 120", `parts=(backup.json${own ? " database.dump" : ""})`,
    ...(engine && database ? [...databaseFiles(engine, database, DUMP[engine]), inside(IMAGES[engine], "tool.sh", ' > "$work/database.dump"'), "parts+=(database.dump)"] : []),
    ...(storage ? [...bucketFiles(storage, 'exec rclone copy "s3:$BUCKET" /work/files'), 'mkdir "$work/files"', inside(RCLONE, "tool.sh"), "parts+=(files)"] : []),
    ...(home ? [
      'for found in "$work"/files/*; do', '  [ -e "$found" ] || continue', `  case "\${found##*/}" in ${Object.keys(home).join("|")}) [ -d "$found" ] && continue ;; esac`,
      `  echo "the bucket has \${found##*/}, which ${product.id} has no folder for"; exit 1`, "done",
    ] : []),
    // The certificates stay: the next server gets its own. S: what a link leads to keeps its name.
    `tar -cz --numeric-owner --anchored --exclude=./${WORK} --exclude=./caddy --exclude=./lost+found --transform='s,^\\./,data/,S' --transform='s,^\\.$,data,S' -C "$work" "\${parts[@]}" -C "$data" . >&3`,
  ]);
}

/** `home`: the database, or the files, go on the server itself. `away`: folders on the server that go into the bucket. */
interface Onto { home: { database: OwnDatabase | null; files: Record<string, string> | null }; away: Record<string, string> | null; drop: string[] }

export function restoreScript(product: Product, engine: DatabaseEngine | null, { database, storage }: Places, onto?: Onto): string {
  const { home, away, drop } = onto ?? { home: { database: null, files: null }, away: null, drop: [] };
  const lines = (folders: Record<string, string> | null, line: (name: string, folder: string) => string[]): string[] => Object.entries(folders ?? {}).flatMap(([name, folder]) => line(name, folder));
  return whole([
    ...head(product),
    "exec 1>&2",
    '[ -f "$work/backup.json" ] && [ -d "$work/data" ]',
    "docker compose down -t 120",
    ...(engine && database ? [...databaseFiles(engine, database, LOAD[engine]), inside(IMAGES[engine], "tool.sh")] : []),
    // In a move, the folders are in the data of the server.
    ...(storage ? [
      ...lines(away, (name, folder) => [`if [ -d "$work/data/${folder}" ]; then mkdir -p "$work/files"; mv "$work/data/${folder}" "$work/files/${name}"; fi`]),
      'if [ -d "$work/files" ]; then', ...bucketFiles(storage, `exec rclone ${onto ? "copy" : "sync"} /work/files "s3:$BUCKET"`), inside(RCLONE, "tool.sh"), "fi",
    ] : []),
    // They belong to whoever has the folder they go into.
    ...lines(home.files, (name, folder) => [
      `if [ -d "$work/files/${name}" ]; then`, `  to="$work/data/${folder}"; rm -rf "$to"`, '  near="$(dirname "$to")"; while [ ! -d "$near" ]; do near="$(dirname "$near")"; done',
      '  (cd "$near" && rest="${to#"$near"/}" && mkdir -p "$(dirname "$rest")")', `  mv "$work/files/${name}" "$to"`,
      '  first="${to#"$near"/}"; chown -R --reference="$near" "$near/${first%%/*}"; chmod -R u=rwX,g=rX,o= "$near/${first%%/*}"', "fi",
    ]),
    ...drop.map((folder) => `rm -rf "$work/data/${folder}"`),
    `find "$data" -mindepth 1 -maxdepth 1 ! -name ${WORK} ! -name caddy ! -name lost+found -exec rm -rf {} +`,
    'find "$work/data" -mindepth 1 -maxdepth 1 ! -name caddy -exec mv -t "$data" {} +',
    'chown --reference="$work/data" "$data"', 'chmod --reference="$work/data" "$data"',
    // Its folder is gone, so it starts empty.
    ...(home.database ? [
      `docker compose up -d --wait ${home.database.service}`,
      `for _ in $(seq 1 60); do ${ownDatabase(home.database.service, "pg_isready -q")} </dev/null && break; sleep 2; done`,
      ownDatabase(home.database.service, 'exec pg_restore -d "$PGDATABASE" --no-owner --no-acl --exit-on-error --single-transaction') + ' < "$work/database.dump"',
      "docker compose down -t 120",
    ] : []),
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
  /** The settings of a product may not say whether the connection is encrypted, and only the user's own database may have none. */
  const withTls = ({ database, storage }: Places, place: DatabaseSettings | null): Places =>
    ({ database: database && place?.kind === "own" ? { ...database, tls: String(place.tls) } : database, storage });
  const secretsOf = ({ database, storage }: Places): string[] => [database?.password, database?.url, storage?.secretAccessKey].filter((s): s is string => Boolean(s));
  const script = (text: string): Readable => Readable.from([Buffer.from(text)]);
  const BASH = rootSh("$S bash -s");

  return {
    async backUp({ ssh: target, product, contents, keepStopped, out, signal }) {
      const { settings, moving } = contents;
      const own = moving?.database && settings.database === null ? product.database?.own ?? null : null;
      const engine = contents.database ?? (own ? null : moving?.database ?? null);
      const files = contents.files || (moving?.files === true && settings.storage !== null);
      const places = withTls(await placesOf(target, product, { database: engine, files }, signal), settings.database);
      const home = moving?.files && files ? product.storage?.folders ?? null : null;
      const result = await ssh.exec(target, BASH, {
        input: script(backupScript(product, `${JSON.stringify(contents)}\n`, engine, places, keepStopped, { own, home })), output: out, signal, timeoutMs: LIMIT,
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

    async restore({ ssh: target, product, contents, source, signal, move }) {
      const { settings, moving } = contents;
      const to = move?.to ?? settings;
      const engine = contents.database ?? (move ? moving?.database ?? null : null);
      // A move can put both where the backup was not made from: on the server, or off it.
      const outside = { database: to.database === null ? null : engine, files: move ? to.storage !== null && (contents.files || move.files) : contents.files };
      const places = withTls(await placesOf(target, product, outside, signal), to.database);
      const own = product.database?.own ?? null;
      const folders = product.storage?.folders ?? null;
      const onto: Onto | undefined = move && {
        home: { database: engine && to.database === null ? own : null, files: move.files && to.storage === null ? folders : null },
        away: move.files && settings.storage === null ? folders : null,
        drop: move.database && own ? [own.folder] : [],
      };
      const fail = (result: ExecResult): DeployError => new DeployError({
        title: "The data could not be put back.", hint: "The backup is still here and unchanged. Check that the disk of the new server is large enough, then try again.", detail: detailOf(result, secretsOf(places)),
      });
      const work = quote(`${foldersOf(product).data}/${WORK}`);
      const { data, install } = foldersOf(product);
      // In a move the disk holds the same data already. Where there is no room for both, the older goes first: the backup has it.
      const room = move ? `if [ "$(df -kP ${data} | awk 'NR == 2 { print $4 }')" -lt "$(du -sk ${data} | awk '{ print int($1 * 1.2) }')" ]; then find ${data} -mindepth 1 -maxdepth 1 ! -name caddy ! -name lost+found ! -name secrets.env -exec rm -rf {} +; fi && ` : "";
      // Nobody should work in a product that is about to get other data.
      const sent = await ssh.exec(target, rootSh(`$S sh -c ${quote(`umask 077; cd ${install} && docker compose down -t 120 >&2 && rm -rf ${work} && ${room}mkdir ${work} && tar -xzpf - --numeric-owner -C ${work}`)}`), { input: source, signal, timeoutMs: LIMIT });
      if (sent.code !== 0) throw fail(sent);
      const done = await ssh.exec(target, BASH, { input: script(restoreScript(product, outside.database, places, onto)), signal, timeoutMs: LIMIT });
      if (done.code !== 0) throw fail(done);
    },

    async tryPlaces({ ssh: target, product, database, storage, signal }) {
      const given = (values: Record<string, string | undefined>): Values => Object.fromEntries(Object.entries(values).map(([name, value]) => [name, value ?? ""]));
      const places: Places = { database: database && given(database.values), storage: storage && given(storage) };
      const result = await ssh.exec(target, BASH, {
        input: script(whole([
          "set -Eeuo pipefail", "umask 077", "export LC_ALL=C", "exec 1>&2", 'work="$(mktemp -d)"', `trap 'rm -rf "$work"' EXIT`,
          ...(database ? [`echo "${TRIED} database" >&2`, ...databaseFiles(database.engine, places.database!, TRY[database.engine]), inside(IMAGES[database.engine], "tool.sh")] : []),
          ...(storage ? [`echo "${TRIED} files" >&2`, ...bucketFiles(places.storage!, TRY_BUCKET), inside(RCLONE, "tool.sh")] : []),
        ])), signal, timeoutMs: 10 * 60_000,
      });
      if (result.code === 0) return;
      const last = [...result.stderr.matchAll(/^deployer-try: (database|files)(?: (used|rights))?\r?$/gm)].at(-1);
      const files = last?.[1] === "files";
      const what = files ? "bucket" : "database";
      const [title, hint] = last?.[2] === "used" ? [`Your ${what} is not empty.`, `The move replaces everything in it. Make an empty ${what} that only ${product.name} uses, then choose that.`]
        : last?.[2] === "rights" ? [`The app may not do enough in your ${what}.`, files ? "Its key has to be able to list, read, write and delete files." : "The user has to own the database, so that it can create and delete everything in it."]
          : last ? [`The server can't use your ${what}.`, `Check the address and the sign-in details, and that a firewall lets the server in. Then try again.`]
            : ["The new place could not be checked.", "Look at the details, then try again."];
      throw new DeployError({ title, hint: `${hint} Nothing was changed.`, detail: detailOf(result, secretsOf(places)) });
    },
  };
}
