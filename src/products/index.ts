// What the Deployer knows about the software it installs, read from a settings file. The files of DraftMesh and of the
// Deployer itself are beside this one. Any other product keeps its own in its repository, as deployer.json, where
// somebody else writes it: every value is checked here before it reaches a page, a script or a server.
// The format is described in docs/products.md.
import { answerField, DATABASE_ENGINES, DATABASE_PASSWORD, EMAIL_PASSWORD, STORAGE_SECRET, type DatabaseEngine, type DeploymentSettings, type FieldErrors, type ListedProduct, type ProductInfo, type Question, type SettingsInput } from "../shared/contract";
import type { SharedData } from "../shared/internal";
import { databaseValues, sharedDatabase, storageValues } from "../shared/data-services";
import { smtpOf } from "../shared/email";
import catalogFile from "./catalog.json";
import deployerFile from "./deployer.json";
import draftmeshFile from "./draftmesh.json";

export const MANIFEST = "deployer.json";

/** Offered to everyone without typing a repository. The rest is read from the repository when somebody chooses one. */
export const CATALOG: readonly ListedProduct[] = catalogFile;

type Env = Record<string, string>;

export interface Product {
  format: 1;
  id: string;
  /** In the middle of a sentence. */
  name: string;
  summary: string;
  /** What a server holds, such as "Your documents". */
  data: string;
  exampleDomain: string;
  /** Building and running it needs a server with this much. */
  memoryGb: number;
  /** A path that answers 200 while it works. */
  health: string;
  /** `service`: what Caddy passes requests to, and the name to look for among the running containers. */
  install: { service: string } & (
    /** DraftMesh's own compose file, which comes with the Terraform configuration. `stage`: of its Dockerfile; `image` names the result. */
    | { stage?: string; image?: string; compose?: undefined }
    /** A compose file in the product's repository. `prepare`: a script to run there first. `generate`: secrets the server makes up. */
    | { compose: string; port: number; prepare?: string; generate: string[] }
  );
  /** It prints a one-time link for the first owner. `started`: what it prints after that; `signIn`: where the link leads once there is an owner. */
  ownerLink?: { path: string; signIn: string; started: string };
  env: Env;
  signIn: {
    builtin: boolean;
    oidc?: { redirect: string; env: Env };
    workos?: { redirect: string; signOut: string; ai?: string; env: Env };
  };
  /** It can send email through a mail service. `required`: it does not work without. `purpose`: what it sends, for the page that asks. */
  email?: { required?: boolean; purpose?: string; env: Env };
  /** It can use a database outside its server. `compose`: a second compose file, which takes the product's own database away. `env`: only set then. */
  database?: { engines: DatabaseEngine[]; compose?: string; env: Env; own?: OwnDatabase; dynamodb?: { tables: DynamoTable[]; env: Env } };
  /**
   * It can keep its files in object storage. `purpose`: which files, for the page that asks. `folders`: where each folder of the bucket is on the
   * server, below the data folder. `stay`: files from before go on working where they are on the server, so only new ones go elsewhere.
   */
  storage?: { purpose?: string; env: Env; folders?: Record<string, string>; stay?: boolean };
  questions: Question[];
}

/** Its database on the server: the official image of PostgreSQL. `service`: in the Compose file; `folder`: its data, below the data folder. */
export interface OwnDatabase { service: string; folder: string }

interface DynamoKey { name: string; type: "S" | "N" | "B" }
/** A table for the app to make. `expires`: the attribute with the time after which DynamoDB deletes an item. */
export interface DynamoTable {
  name: string;
  key: DynamoKey;
  sort?: DynamoKey;
  expires?: string;
  indexes: { name: string; key: DynamoKey; sort?: DynamoKey }[];
}

/** The file is not one this Deployer can use. The message says what to change in it. */
export class InvalidProduct extends Error {}

const PLACEHOLDERS = {
  env: ["repository", "branch", "networks", "domain"],
  oidc: ["issuer", "clientId", "clientSecret", "name"],
  workos: ["clientId", "clientSecret", "organizationId", "joinRole", "authkitDomain", "name"],
  email: ["host", "port", "security", "username", "password", "from"],
  database: ["engine", "host", "port", "name", "username", "password", "tls", "sslmode", "url"],
  dynamodb: ["endpoint", "region", "prefix", "accessKeyId", "secretAccessKey"],
  storage: ["endpoint", "region", "bucket", "accessKeyId", "secretAccessKey", "pathStyle"],
} as const;

const ID = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const SERVICE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const URL_PATH = /^\/[A-Za-z0-9/_.-]*(\?[A-Za-z0-9=&_.-]+)?$/;
/** Inside the repository: no "..", nothing hidden behind a leading dash. */
const FILE = /^(?!.*(^|\/)\.\.?(\/|$))[A-Za-z0-9_.][A-Za-z0-9_./-]*[A-Za-z0-9_-]$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
/** What the installation sets itself, or Docker reads. */
const RESERVED_ENV = /^(DEPLOYER|DM|COMPOSE|DOCKER)_|^DRAFTMESH_(DOMAIN|IMAGE|DATA_DIR|BIND|PORT|PUBLIC_ORIGIN|TRUSTED_PROXY)$/;
const DOMAIN = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;

type Reader<T> = (value: unknown, at: string) => T;
const wrong = (at: string, need: string): never => { throw new InvalidProduct(`"${at}" ${need}.`); };

const text = (max: number, pattern?: RegExp, need = "has a value that is not allowed"): Reader<string> => (v, at) => {
  if (typeof v !== "string" || v.trim() === "" || v.length > max || /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/.test(v)) return wrong(at, `must be a text of 1 to ${max} characters on one line`);
  return pattern && !pattern.test(v) ? wrong(at, need) : v;
};
const whole = (min: number, max: number): Reader<number> => (v, at) =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max ? v : wrong(at, `must be a whole number from ${min} to ${max}`);
const flag: Reader<boolean> = (v, at) => (typeof v === "boolean" ? v : wrong(at, "must be true or false"));
const maybe = <T>(read: Reader<T>): Reader<T | undefined> => (v, at) => (v === undefined ? undefined : read(v, at));
const listOf = <T>(max: number, read: Reader<T>): Reader<T[]> => (v, at) => {
  if (v === undefined) return [];
  return Array.isArray(v) && v.length <= max ? v.map((item, i) => read(item, `${at}[${i}]`)) : wrong(at, `must be a list of at most ${max}`);
};

function fields(v: unknown, at: string): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? v as Record<string, unknown> : wrong(at, "must be an object");
}

/** Exactly these fields: a misspelled one would otherwise be ignored without a word. */
function shape<T>(v: unknown, at: string, readers: { [K in keyof T]-?: Reader<T[K]> }): T {
  const given = fields(v, at || MANIFEST);
  const path = (key: string): string => (at ? `${at}.${key}` : key);
  for (const key of Object.keys(given)) if (!Object.hasOwn(readers, key)) wrong(path(key), "is not a field this Deployer knows. A newer Deployer may");
  const out: Record<string, unknown> = {};
  for (const [key, read] of Object.entries(readers) as [string, Reader<unknown>][]) {
    const value = read(Object.hasOwn(given, key) ? given[key] : undefined, path(key));
    if (value !== undefined) out[key] = value;
  }
  return out as T;
}

const envName: Reader<string> = (v, at) => {
  const name = text(100, ENV_NAME, "must be the name of an environment variable")(v, at);
  return RESERVED_ENV.test(name) ? wrong(at, `may not be ${name}: the Deployer sets it`) : name;
};
const urlPath = text(200, URL_PATH, "must be a path such as /healthz");
/** It goes into a pattern the server's log is searched with. */
const plainPath = text(200, /^\/[A-Za-z0-9/_-]*$/, "must be a path of letters, digits, dashes and slashes");

const envOf = (allowed: readonly string[]): Reader<Env> => (v, at) => {
  if (v === undefined) return {};
  return Object.fromEntries(Object.entries(fields(v, at)).map(([name, template]) => {
    envName(name, `${at}.${name}`);
    const value = text(500, /^[^'\\]*$/, "may not contain a single quote or a backslash")(template, `${at}.${name}`);
    for (const [, key] of value.matchAll(/\{([^}]*)\}/g)) if (!allowed.includes(key!)) wrong(`${at}.${name}`, `has {${key}}, but only {${allowed.join("}, {")}} can be used there`);
    return [name, value];
  }));
};

const question: Reader<Question> = (v, at) => shape<Question>(v, at, {
  id: text(40, /^[a-z][A-Za-z0-9]*$/, "must be letters and digits, starting with a small letter"),
  env: envName,
  label: text(80),
  hint: maybe(text(400)),
  type: (type, where) => (type === "text" || type === "email" || type === "password" ? type : wrong(where, "must be text, email or password")),
  minLength: maybe(whole(1, 100)),
  optional: maybe(flag),
});

const composeFile = text(200, FILE, "must be a file in the repository, such as deploy/compose.yaml");
const engine: Reader<DatabaseEngine> = (v, at) => DATABASE_ENGINES.find((known) => known === v) ?? wrong(at, `must be one of ${DATABASE_ENGINES.join(", ")}`);
const engines: Reader<DatabaseEngine[]> = (v, at) => {
  const all = listOf(DATABASE_ENGINES.length, engine)(v, at);
  return all.length > 0 && new Set(all).size === all.length ? all : wrong(at, "must name at least one database, and each only once");
};

const tableName = text(100, /^[A-Za-z0-9_.-]{3,100}$/, "must be 3 to 100 letters, digits, dots, dashes and underscores");
const attribute = text(255, /^[A-Za-z0-9_.:#-]+$/, "must be the name of an attribute");
const dynamoKey: Reader<DynamoKey> = (v, at) => shape<DynamoKey>(v, at, {
  name: attribute, type: (type, where) => (type === "S" || type === "N" || type === "B" ? type : wrong(where, "must be S, N or B")),
});
const table: Reader<DynamoTable> = (v, at) => {
  const read = shape<DynamoTable>(v, at, {
    name: tableName, key: dynamoKey, sort: maybe(dynamoKey), expires: maybe(attribute),
    indexes: listOf(20, (i, where) => shape<DynamoTable["indexes"][number]>(i, where, { name: tableName, key: dynamoKey, sort: maybe(dynamoKey) })),
  });
  if (new Set(read.indexes.map((i) => i.name)).size < read.indexes.length) wrong(`${at}.indexes`, "has two with the same name");
  const types = new Map<string, string>();
  for (const part of [read, ...read.indexes]) {
    if (part.key.name === part.sort?.name) wrong(at, `uses ${part.key.name} for both parts of a key`);
    for (const key of [part.key, part.sort]) {
      if (key && (types.get(key.name) ?? key.type) !== key.type) wrong(at, `gives ${key.name} two types`);
      if (key) types.set(key.name, key.type);
    }
  }
  return read;
};
const tables: Reader<DynamoTable[]> = (v, at) => {
  const all = listOf(50, table)(v, at);
  return all.length > 0 && new Set(all.map((t) => t.name)).size === all.length ? all : wrong(at, "must name at least one table, and each only once");
};

const install: Reader<Product["install"]> = (v, at) => {
  const service = text(63, SERVICE, "must be the name of a service in the compose file");
  if (fields(v, at).compose === undefined) return shape<Extract<Product["install"], { compose?: undefined }>>(v, at, {
    service, stage: maybe(text(60, SERVICE)), image: maybe(text(200, /^[a-z0-9][a-z0-9._/:-]*$/)),
    compose: () => undefined,
  });
  return shape<Extract<Product["install"], { compose: string }>>(v, at, {
    service, compose: composeFile, port: whole(1, 65535), prepare: maybe(composeFile), generate: listOf(20, envName),
  });
};

/** Below the data folder, and none that the Deployer keeps there itself. */
const dataFolder: Reader<string> = (v, at) => {
  const folder = text(200, FILE, "must be a folder below the data folder, such as postgres")(v, at);
  return /^((caddy|lost\+found|secrets\.env)(\/|$)|\.)/.test(folder) ? wrong(at, "may not be one of the Deployer's own folders") : folder;
};
const inside = (a: string, b: string): boolean => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
const folders: Reader<Record<string, string>> = (v, at) => {
  const all = Object.entries(fields(v, at)).map(([name, folder]) => {
    if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}$/.test(name)) wrong(`${at}.${name}`, "must be the name of a folder at the top of the bucket");
    return [name, dataFolder(folder, `${at}.${name}`)] as const;
  });
  if (all.length === 0 || all.length > 30) wrong(at, "must name 1 to 30 folders");
  if (all.some(([, a], i) => all.some(([, b], j) => i < j && inside(a, b)))) wrong(at, "has a folder inside another one");
  return Object.fromEntries(all);
};

/** The secrets the Deployer asks for itself, by where they are among the secret answers. */
export const ownSecrets = ({ email, database, storage }: Product): string[] =>
  [...(email ? [EMAIL_PASSWORD] : []), ...(database ? [DATABASE_PASSWORD] : []), ...(storage ? [STORAGE_SECRET] : [])];

/** Checks a settings file. Throws InvalidProduct. */
export function parseProduct(value: unknown): Product {
  const format = fields(value, MANIFEST).format;
  if (format !== 1) wrong("format", "must be 1. A newer Deployer may know other formats");
  const product = shape<Product>(value, "", {
    format: () => 1,
    id: text(30, ID, "must be small letters, digits and single dashes, starting with a letter"),
    name: text(40),
    summary: text(200),
    data: (v, at) => (v === undefined ? "Your data" : text(40)(v, at)),
    exampleDomain: (v, at) => (v === undefined ? "app.example.com" : text(100, DOMAIN, "must be a name such as app.example.com")(v, at)),
    memoryGb: (v, at) => (v === undefined ? 4 : whole(2, 64)(v, at)),
    health: urlPath,
    install,
    ownerLink: (v, at) => (v === undefined ? undefined : shape<NonNullable<Product["ownerLink"]>>(v, at, {
      path: plainPath, signIn: plainPath, started: text(80, /^[A-Za-z0-9 ]+$/, "must be letters, digits and spaces"),
    })),
    env: envOf(PLACEHOLDERS.env),
    signIn: (v, at) => (v === undefined ? { builtin: true } : shape<Product["signIn"]>(v, at, {
      builtin: flag,
      oidc: (o, where) => (o === undefined ? undefined : shape<NonNullable<Product["signIn"]["oidc"]>>(o, where, { redirect: urlPath, env: envOf(PLACEHOLDERS.oidc) })),
      workos: (w, where) => (w === undefined ? undefined : shape<NonNullable<Product["signIn"]["workos"]>>(w, where, {
        redirect: urlPath, signOut: urlPath, ai: maybe(urlPath), env: envOf(PLACEHOLDERS.workos),
      })),
    })),
    email: (e, at) => (e === undefined ? undefined : shape<NonNullable<Product["email"]>>(e, at, {
      required: maybe(flag), purpose: maybe(text(200)), env: envOf(PLACEHOLDERS.email),
    })),
    database: (d, at) => (d === undefined ? undefined : shape<NonNullable<Product["database"]>>(d, at, {
      // One that only works with DynamoDB has no others.
      engines: (e, where) => (e === undefined && fields(d, at).dynamodb !== undefined ? [] : engines(e, where)), compose: maybe(composeFile), env: envOf(PLACEHOLDERS.database),
      own: maybe((o, where) => shape<OwnDatabase>(o, where, { service: text(63, SERVICE, "must be the name of a service in the compose file"), folder: dataFolder })),
      dynamodb: (t, where) => (t === undefined ? undefined : shape<NonNullable<NonNullable<Product["database"]>["dynamodb"]>>(t, where, { tables, env: envOf(PLACEHOLDERS.dynamodb) })),
    })),
    storage: (s, at) => (s === undefined ? undefined : shape<NonNullable<Product["storage"]>>(s, at, {
      purpose: maybe(text(200)), env: envOf(PLACEHOLDERS.storage), folders: maybe(folders), stay: maybe(flag),
    })),
    questions: listOf(20, question),
  });
  const { signIn, questions } = product;
  if (product.install.service === "caddy") wrong("install.service", "may not be caddy: that is the Deployer's own");
  if (!signIn.builtin && !signIn.oidc && !signIn.workos) wrong("signIn", "needs at least one way to sign in");
  const twice = (names: string[]): string | undefined => names.find((name, i) => names.indexOf(name) !== i);
  const id = twice(questions.map((q) => q.id));
  if (id) wrong("questions", `has two questions with the id ${id}`);
  for (const own of ownSecrets(product)) if (questions.some((q) => q.id === own)) wrong("questions", `may not use the id ${own}: the Deployer asks for that itself`);
  if (product.database?.own && !product.database.engines.includes("postgres")) wrong("database.own", "is for a product whose engines include postgres");
  if (product.storage?.folders && product.storage.stay) wrong("storage.stay", "can't be used together with folders");
  const ownFolder = product.database?.own?.folder;
  if (ownFolder && Object.values(product.storage?.folders ?? {}).some((folder) => inside(folder, ownFolder))) wrong("storage.folders", "may not have the folder of the database");
  const connects = { database: product.database?.engines.length ? product.database.env : undefined, "database.dynamodb": product.database?.dynamodb?.env, storage: product.storage?.env };
  for (const [key, env] of Object.entries(connects)) if (env && Object.keys(env).length === 0) wrong(`${key}.env`, "needs at least one setting, or the product would not know where to connect");
  const generated = product.install.compose === undefined ? [] : product.install.generate;
  const always = [...questions.map((q) => q.env), ...generated, ...[product, product.email, product.database, product.storage].flatMap((part) => Object.keys(part?.env ?? {}))];
  // Only one of the two kinds of database is ever set, so they may share names.
  const tablesEnv = Object.keys(product.database?.dynamodb?.env ?? {});
  const databaseEnv = product.database?.env ?? {};
  const others = always.filter((name) => !tablesEnv.includes(name) || !Object.hasOwn(databaseEnv, name));
  const name = [signIn.oidc, signIn.workos].map((way) => twice([...always, ...Object.keys(way?.env ?? {})]) ?? twice([...others, ...tablesEnv, ...Object.keys(way?.env ?? {})])).find(Boolean);
  if (name) wrong(MANIFEST, `sets ${name} in two places`);
  return product;
}

export const DRAFTMESH = parseProduct(draftmeshFile);
export const DEPLOYER = parseProduct(deployerFile);
const BUILT_IN: ReadonlyMap<string, Product> = new Map([DRAFTMESH, DEPLOYER].map((p) => [p.id, p]));
export const isBuiltIn = (id: string): boolean => BUILT_IN.has(id);

/** The same, from the text of a file in somebody's repository. */
export function readManifest(json: string): Product {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new InvalidProduct("It is not valid JSON.");
  }
  const product = parseProduct(value);
  if (isBuiltIn(product.id)) wrong("id", `may not be ${product.id}, which is taken`);
  if (product.install.compose === undefined) wrong("install.compose", "is missing");
  return product;
}

/** What a deployment runs, as its record says: a product from elsewhere is kept with the release it came with. */
export function productOf({ product, definition }: { product: string; definition: Product | null }): Product {
  const found = BUILT_IN.get(product) ?? definition;
  if (!found) throw new Error(`Unknown product ${product}`);
  return found;
}

/** A name at the start of a sentence. */
export const sentence = (name: string): string => name.charAt(0).toUpperCase() + name.slice(1);

/** Where it lives on a server. Folders of their own, so that no id can name one of the system's. */
export const foldersOf = ({ id, install: { compose } }: Product): { install: string; data: string } =>
  compose === undefined ? { install: "/opt/draftmesh", data: "/var/lib/draftmesh" } : { install: `/opt/deployer/${id}`, data: `/var/lib/deployer/${id}` };

const opensFrom = ({ env }: Product): boolean => Object.values(env).some((template) => template.includes("{networks}"));

/** What the pages may know. */
export const infoOf = (product: Product): ProductInfo => ({
  id: product.id, name: product.name, summary: product.summary, data: product.data, exampleDomain: product.exampleDomain, memoryGb: product.memoryGb,
  ownerLink: product.ownerLink !== undefined, networks: opensFrom(product), customImage: product.install.compose === undefined, questions: product.questions,
  email: product.email ? { required: product.email.required ?? false, purpose: product.email.purpose ?? null } : null,
  database: product.database ? { engines: product.database.engines, dynamodb: product.database.dynamodb !== undefined, own: product.database.own !== undefined } : null,
  storage: product.storage ? { purpose: product.storage.purpose ?? null, moves: product.storage.folders ? "both" : product.storage.stay ? "away" : null, stay: product.storage.stay ?? false } : null,
  signIn: { builtin: product.signIn.builtin, oidc: product.signIn.oidc?.redirect ?? null, workos: product.signIn.workos !== undefined, workosAi: product.signIn.workos?.ai !== undefined },
  dataFolder: foldersOf(product).data,
});

/** A setting whose template names something that is empty is left out. */
function fill(env: Env, values: Record<string, string | undefined>): Env {
  return Object.fromEntries(Object.entries(env)
    .filter(([, template]) => [...template.matchAll(/\{(\w+)\}/g)].every(([, key]) => values[key!]))
    .map(([name, template]) => [name, template.replace(/\{(\w+)\}/g, (_all, key: string) => values[key]!)]));
}

/** The settings of the product's own on the server, except those for what Terraform makes: it fills them in. Holds secrets. */
export function envFor(
  product: Product, { settings, repository, branch, sharedData }: { settings: DeploymentSettings; repository: string; branch: string; sharedData?: SharedData | null },
  clientSecret: string | undefined, secretAnswers: Record<string, string>,
): Env {
  const { signIn, allowedNetworks, domain, email, database, storage } = settings;
  const answers = Object.fromEntries(product.questions.flatMap(({ id, env, type }) => {
    const answer = (type === "password" ? secretAnswers : settings.answers)[id];
    return answer ? [[env, answer]] : [];
  }));
  return {
    ...fill(product.env, { repository, branch, networks: allowedNetworks.join(","), domain }),
    ...answers,
    ...(email ? fill(product.email?.env ?? {}, smtpOf(email, secretAnswers[EMAIL_PASSWORD])) : {}),
    ...(database?.kind === "own" ? fill(product.database?.env ?? {}, databaseValues(database, secretAnswers[DATABASE_PASSWORD])) : {}),
    ...(database?.kind === "shared" && sharedData ? fill(product.database?.env ?? {}, databaseValues(sharedDatabase(database.engine, sharedData), secretAnswers[DATABASE_PASSWORD])) : {}),
    ...(storage?.kind === "own" ? fill(product.storage?.env ?? {}, storageValues(storage, secretAnswers[STORAGE_SECRET])) : {}),
    ...(signIn.kind === "oidc" ? fill(product.signIn.oidc?.env ?? {}, { ...signIn, name: signIn.name.trim(), clientSecret })
      : signIn.kind === "workos" ? fill(product.signIn.workos?.env ?? {}, { ...signIn, name: signIn.name.trim(), clientSecret, joinRole: signIn.organizationId && signIn.joinRole })
        : {}),
  };
}

/** What is wrong with the answers in the form. A password that is not in the form may be saved already: see missingAnswers. */
export function answerErrors(product: Product, { answers, secretAnswers = {} }: SettingsInput): FieldErrors {
  const errors: FieldErrors = {};
  for (const { id, type, minLength = 1, optional } of product.questions) {
    const secret = type === "password";
    const answer = (secret ? secretAnswers : answers)[id];
    if (secret && answer === undefined) continue;
    const at = answerField(id);
    if (!answer?.trim()) {
      if (!optional) errors[at] = "This needs an answer.";
    } else if (/['\r\n\u0000]/.test(answer) || answer.endsWith("\\")) errors[at] = "This may not contain a single quote (') or end with a backslash (\\).";
    else if (answer.length > 500) errors[at] = "Use at most 500 characters.";
    else if (answer.length < minLength) errors[at] = `Use at least ${minLength} characters.`;
    else if (type === "email" && !/^[^\s@"<>]+@([a-z0-9-]+\.)+[a-z]{2,}$/i.test(answer)) errors[at] = "Enter an email address, such as you@example.com.";
  }
  return errors;
}

/** Passwords the product needs, and nobody has entered or this computer no longer has. */
export const missingAnswers = (product: Product, known: Record<string, string>): string[] =>
  product.questions.filter((q) => q.type === "password" && !q.optional && !known[q.id]).map((q) => q.id);
