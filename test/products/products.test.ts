import { describe, expect, it } from "vitest";
import { CATALOG, DEPLOYER, DRAFTMESH, answerErrors, envFor, foldersOf, infoOf, missingAnswers, parseProduct, productOf, readManifest } from "../../src/products";
import { storageValues } from "../../src/shared/data-services";
import { LIBRARY } from "../../src/renderer/fake-api";
import { input, record, TRACKER, TRACKER_FILE } from "../main/fakes";

const changed = (over: object, install: object = {}) => ({ ...TRACKER_FILE, ...over, install: { ...TRACKER_FILE.install, ...install } });

describe("a settings file", () => {
  it("fills in what may be left out", () => {
    expect(TRACKER).toMatchObject({ data: "Your data", exampleDomain: "app.example.com", memoryGb: 4, env: {}, signIn: { builtin: true } });
    expect(readManifest(JSON.stringify(TRACKER_FILE))).toEqual(TRACKER);
  });

  it.each<[string, object, RegExp]>([
    ["another format", changed({ format: 2 }), /"format" must be 1/],
    ["a misspelled field", changed({ helth: "/x" }), /"helth" is not a field/],
    ["no health check", changed({ health: undefined }), /"health"/],
    ["an id that is a path", changed({ id: "../etc" }), /"id"/],
    ["the id of a built-in product", changed({ id: "draftmesh" }), /which is taken/],
    ["a name on two lines", changed({ name: "a\nb" }), /"name"/],
    ["no compose file", { ...changed({}), install: { service: "api" } }, /"install.compose" is missing/],
    ["a compose file outside the repository", changed({}, { compose: "deploy/../../x.yaml" }), /"install.compose"/],
    ["a command as the script", changed({}, { prepare: "x.sh; reboot" }), /"install.prepare"/],
    ["an option as the script", changed({}, { prepare: "-c" }), /"install.prepare"/],
    ["the service of the proxy", changed({}, { service: "caddy" }), /"install.service"/],
    ["a port as text", changed({}, { port: "8080" }), /"install.port"/],
    ["a setting of the installation", changed({}, { generate: ["COMPOSE_FILE"] }), /the Deployer sets it/],
    ["a setting that is set twice", changed({}, { generate: ["OWNER_EMAIL"] }), /OWNER_EMAIL in two places/],
    ["an unknown placeholder", changed({ env: { A: "{token}" } }), /\{token\}/],
    ["a quote in a setting", changed({ env: { A: "x' y" } }), /single quote/],
    ["no way to sign in", changed({ signIn: { builtin: false } }), /at least one way/],
    ["two questions with one id", changed({ questions: [TRACKER_FILE.questions[0], { ...TRACKER_FILE.questions[0], env: "B" }] }), /two questions/],
    ["a database nobody knows", changed({ database: { engines: ["oracle"], env: { DB: "{url}" } } }), /must be one of postgres, mysql, mongodb/],
    ["a database twice", changed({ database: { engines: ["mysql", "mysql"], env: { DB: "{url}" } } }), /each only once/],
    ["no kind of database", changed({ database: { env: { DB: "{url}" } } }), /at least one database/],
    ["a second compose file outside the repository", changed({ database: { engines: ["mysql"], compose: "../x.yaml", env: { DB: "{url}" } } }), /"database.compose"/],
    ["a storage without a setting", changed({ storage: { env: {} } }), /"storage.env" needs at least one/],
    ["a setting of the storage that is set twice", changed({ storage: { env: { OWNER_EMAIL: "{bucket}" } } }), /OWNER_EMAIL in two places/],
    ["a question with the id of the database password", changed({ questions: [{ ...TRACKER_FILE.questions[0], id: "databasePassword" }], database: { engines: ["mysql"], env: { DB: "{url}" } } }), /may not use the id databasePassword/],
  ])("may not have %s", (_what, file, message) => {
    expect(() => readManifest(JSON.stringify(file))).toThrow(message);
  });

  it("must be JSON, and an object", () => {
    expect(() => readManifest("{")).toThrow("not valid JSON");
    expect(() => parseProduct([])).toThrow("must be an object");
  });
});

describe("the products", () => {
  it("keep the folders of the servers that already run", () => {
    for (const product of [DRAFTMESH, DEPLOYER]) expect(foldersOf(product)).toEqual({ install: "/opt/draftmesh", data: "/var/lib/draftmesh" });
    expect(foldersOf(TRACKER)).toEqual({ install: "/opt/deployer/tracker", data: "/var/lib/deployer/tracker" });
  });

  it("come from the record, but a built-in one never does", () => {
    expect(productOf({ product: "tracker", definition: TRACKER })).toBe(TRACKER);
    expect(productOf({ product: "draftmesh", definition: TRACKER })).toBe(DRAFTMESH);
    expect(() => productOf({ product: "tracker", definition: null })).toThrow("Unknown product");
  });

  it("tell the pages nothing about the installation", () => {
    expect(JSON.stringify(infoOf(TRACKER))).not.toMatch(/compose|generate|prepare/);
  });
});

describe("data that is not on the server", () => {
  const envOf = (settings: Parameters<typeof input>[0], secrets = {}) => envFor(LIBRARY, { settings: input(settings), repository: "", branch: "" }, undefined, secrets);
  const database = { kind: "own" as const, engine: "postgres" as const, host: "db.example.com", port: 5432, name: "library", username: "app@team", tls: true };
  const storage = { kind: "own" as const, endpoint: "https://s3.example.com", region: "us-east-1", bucket: "uploads", accessKeyId: "AKIAEXAMPLE" };

  it("is filled in for what the user has, and left to Terraform for what it makes", () => {
    expect(envOf({ database }, { databasePassword: "p/w:1" })).toEqual({ DATABASE_URL: "postgres://app%40team:p%2Fw%3A1@db.example.com:5432/library?sslmode=require" });
    expect(envOf({ database: { ...database, engine: "mysql", tls: false } }, { databasePassword: "x" }).DATABASE_URL).toBe("mysql://app%40team:x@db.example.com:5432/library?sslmode=disable");
    expect(envOf({ storage }, { storageSecret: "s" })).toEqual({ S3_BUCKET: "uploads", S3_KEY: "AKIAEXAMPLE", S3_SECRET: "s" });
    expect(envOf({ database: { kind: "managed", size: "x" }, storage: { kind: "managed" } })).toEqual({});
    expect(envOf({})).toEqual({});
  });

  it("describes DynamoDB tables, also for a product that knows no other database", () => {
    const pk = { name: "pk", type: "S" };
    const dynamodb = (tables: unknown, env: unknown = { T: "{prefix}" }) => parseProduct({ ...TRACKER, database: { dynamodb: { tables, env } } }).database;
    expect(dynamodb([{ name: "items", key: pk }])).toEqual({ engines: [], env: {}, dynamodb: { tables: [{ name: "items", key: pk, indexes: [] }], env: { T: "{prefix}" } } });
    expect(infoOf(parseProduct({ ...TRACKER, database: { dynamodb: { tables: [{ name: "items", key: pk }], env: { T: "{prefix}" } } } })).database).toEqual({ engines: [], dynamodb: true, own: false });
    expect(() => parseProduct({ ...TRACKER, database: { env: { A: "{host}" } } })).toThrow("at least one database");
    const index = { name: "by-x", key: { name: "x", type: "S" } };
    for (const [tables, message] of [
      [[], "at least one table"], [[{ name: "items", key: pk }, { name: "items", key: pk }], "only once"], [[{ name: "a/b", key: pk }], "3 to 100"], [[{ name: "items", key: { name: "pk", type: "text" } }], "S, N or B"],
      [[{ name: "items", key: pk, sort: pk }], "both parts"], [[{ name: "items", key: pk, indexes: [{ name: "by-pk", key: { name: "pk", type: "N" } }] }], "two types"], [[{ name: "items", key: pk, indexes: [index, index] }], "same name"],
    ] as const) expect(() => dynamodb(tables)).toThrow(message);
    expect(() => dynamodb([{ name: "items", key: pk }], {})).toThrow("database.dynamodb.env");
    expect(() => dynamodb([{ name: "items", key: pk }], { T: "{host}" })).toThrow("{host}");
    expect(() => dynamodb([{ name: "items", key: pk }], { OWNER_EMAIL: "{prefix}" })).toThrow("two places");
    // Only one of them is set at a time.
    const both = { engines: ["postgres"], env: { DB: "{url}" }, dynamodb: { tables: [{ name: "items", key: pk }], env: { DB: "{prefix}" } } };
    expect(parseProduct({ ...TRACKER, database: both }).database?.dynamodb?.env).toEqual({ DB: "{prefix}" });
  });

  it("says how the app can move it, and names no folder that is not the product's", () => {
    const own = { service: "db", folder: "postgres" };
    const database = { engines: ["postgres"], env: { DB: "{url}" }, own };
    const storage = { env: { B: "{bucket}" }, folders: { lfs: "git/lfs", avatars: "data/avatars" } };
    expect(infoOf(parseProduct({ ...TRACKER, database, storage }))).toMatchObject({ database: { own: true }, storage: { moves: "both", stay: false } });
    expect(infoOf(parseProduct({ ...TRACKER, storage: { env: storage.env, stay: true } })).storage).toMatchObject({ moves: "away", stay: true });
    expect(infoOf(parseProduct({ ...TRACKER, storage: { env: storage.env } })).storage).toMatchObject({ moves: null });
    for (const folder of ["../etc", "/etc", "a/../b", "caddy", "caddy/data", "secrets.env", "lost+found", ".deployer-backup", "a b", "$(id)", ""]) {
      expect(() => parseProduct({ ...TRACKER, database: { ...database, own: { ...own, folder } } }), folder).toThrow("database.own.folder");
      expect(() => parseProduct({ ...TRACKER, storage: { ...storage, folders: { lfs: folder } } }), folder).toThrow("storage.folders.lfs");
    }
    expect(() => parseProduct({ ...TRACKER, database: { ...database, own: { ...own, service: "db;id" } } })).toThrow("database.own.service");
    expect(() => parseProduct({ ...TRACKER, storage: { ...storage, folders: { "a/b": "x" } } })).toThrow("top of the bucket");
    expect(() => parseProduct({ ...TRACKER, storage: { ...storage, folders: { a: "files", b: "files/b" } } })).toThrow("inside another");
    expect(() => parseProduct({ ...TRACKER, storage: { ...storage, folders: { a: "postgres/x" } }, database })).toThrow("folder of the database");
    expect(() => parseProduct({ ...TRACKER, storage: { ...storage, stay: true } })).toThrow("together");
    expect(() => parseProduct({ ...TRACKER, database: { ...database, engines: ["mysql"] } })).toThrow("postgres");
  });

  it("puts the bucket in the path, except at Amazon", () => {
    expect(storageValues(storage, "s").pathStyle).toBe("true");
    expect(storageValues({ ...storage, endpoint: "https://s3.eu-west-1.amazonaws.com" }, "s").pathStyle).toBe("false");
  });
});

describe("answers", () => {
  const good = { answers: { email: "a@example.com" }, secretAnswers: { password: "long enough $1" } };

  it("reach the server under the names in the file", () => {
    const settings = input({ ...good });
    expect(envFor(TRACKER, record({ settings }), undefined, good.secretAnswers)).toEqual({ OWNER_EMAIL: "a@example.com", OWNER_PASSWORD: "long enough $1" });
  });

  it("are checked", () => {
    expect(answerErrors(TRACKER, input(good))).toEqual({});
    expect(answerErrors(TRACKER, input({ answers: { email: "a" }, secretAnswers: { password: "short" } })))
      .toEqual({ "answer.email": expect.stringContaining("email address"), "answer.password": "Use at least 12 characters." });
    // They end up in single quotes.
    for (const password of ["it's a password", "a long password\nA=1", "a long password\\"]) {
      expect(answerErrors(TRACKER, input({ ...good, secretAnswers: { password } }))).toHaveProperty(["answer.password"]);
    }
  });

  it("leave the name of the email password to the Deployer", () => {
    const asks = { ...TRACKER, questions: [{ id: "emailPassword", env: "A", label: "A", type: "password" }] };
    expect(parseProduct(asks).questions).toHaveLength(1);
    expect(() => parseProduct({ ...asks, email: { env: { SMTP_HOST: "{host}" } } })).toThrow("emailPassword");
    expect(() => parseProduct({ ...TRACKER, email: { env: { SMTP_HOST: "{server}" } } })).toThrow("{server}");
    expect(() => parseProduct({ ...TRACKER, email: { env: { OWNER_EMAIL: "{from}" } } })).toThrow("two places");
  });

  it("say what email is for, and whether the product needs it", () => {
    const env = { SMTP_HOST: "{host}" };
    expect([TRACKER, DEPLOYER].map((product) => infoOf(product).email)).toEqual([null, null]);
    expect(infoOf(DRAFTMESH).email).toMatchObject({ required: false, purpose: expect.stringContaining("forgot their password") });
    expect(infoOf(parseProduct({ ...TRACKER, email: { env } })).email).toEqual({ required: false, purpose: null });
    expect(infoOf(parseProduct({ ...TRACKER, email: { env, required: true, purpose: "News." } })).email).toEqual({ required: true, purpose: "News." });
    expect(() => parseProduct({ ...TRACKER, email: { env, required: "yes" } })).toThrow("true or false");
  });

  it("that are secret may be saved already", () => {
    expect(answerErrors(TRACKER, input({ answers: good.answers }))).toEqual({});
    expect(missingAnswers(TRACKER, {})).toEqual(["password"]);
    expect(missingAnswers(TRACKER, good.secretAnswers)).toEqual([]);
  });
});

it("lists products that anyone can find", () => {
  const ids = CATALOG.map(({ id }) => id);
  expect(new Set([...ids, DRAFTMESH.id, DEPLOYER.id]).size).toBe(ids.length + 2);
  for (const { id, name, summary, repository, branch } of CATALOG) {
    expect(id).toMatch(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/);
    expect(repository).toMatch(/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/);
    expect([name, summary, branch].every((text) => text.length > 0)).toBe(true);
  }
});
