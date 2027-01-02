// The repository new servers and updates of a product come from: the public one, a fork, or a copy on a
// GitHub Enterprise or Forgejo server. Only the commit id is read here, and an added product's settings file. The
// server itself downloads and builds the rest, and the Terraform configuration is always the one this
// Deployer carries.
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SourceInput, SourceView, UserError } from "../shared/contract";
import { InvalidProduct, MANIFEST, readManifest, type Product } from "../products";
import { DeployError, type Checks, type Release, type SecretBox, type Source } from "../shared/internal";
import { writeAtomic } from "./files";

/** SHA-1, or SHA-256 in the newer kind of repository. */
const COMMIT = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9](:\d{1,5})?$/;
const PART = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
/** What Git allows, less what would need escaping. */
const BRANCH = /^(?!.*(\.\.|\/\/|\.lock(\/|$)))[A-Za-z0-9_][A-Za-z0-9._\/-]{0,199}(?<![./])$/;
const TIMEOUT_MS = 20_000;
/** A settings file has no business being longer. */
const MANIFEST_LENGTH = 64 * 1024;

/** The fields of a SourceInput that are wrong. */
export class InvalidSource extends DeployError {
  constructor(readonly fields: Record<string, string>, user = { title: "The repository could not be saved.", hint: "Correct the marked fields, then save again." }) {
    super(user);
  }
}

/** As many checks as one answer holds, and how many answers are read. */
const PAGE = 100;
const PAGES = 5;

const refuse = (title: string, hint: string): DeployError => new DeployError({ title, hint });

/** "https://host/owner/name", from any way people write it; null when it is none. */
export function parseRepository(text: string): string | null {
  const trimmed = text.trim().replace(/\/+$/, "").replace(/\.git$/, "");
  const [, scheme, rest] = /^([a-z]+:\/\/)?(.*)$/i.exec(trimmed)!;
  if (scheme && scheme.toLowerCase() !== "https://") return null;
  const parts = rest!.split("/");
  const [name, owner, host = "github.com"] = parts.reverse();
  if (parts.length < 2 || parts.length > 3 || (scheme && parts.length !== 3)) return null;
  const at = host.toLowerCase().replace(/^www\.github\.com$/, "github.com");
  return HOST.test(at) && PART.test(owner!) && PART.test(name!) ? `https://${at}/${owner}/${name}` : null;
}

/** What answers at the address of a repository. Gitea, which Forgejo comes from, counts as Forgejo. */
type Host = "github" | "forgejo";
const isGithub = (host: string): boolean => host === "github.com" || host.endsWith(".ghe.com");
/** What a Forgejo that nobody may use without an account says to everybody else, whatever they ask. */
const SIGN_IN_FIRST = "Only signed in user is allowed to call APIs.";

/** Where the REST API for the repository is. */
export function apiOf(repository: string, kind: Host = "github"): string {
  const { host, pathname } = new URL(repository);
  const base = kind === "forgejo" ? `https://${host}/api/v1`
    : host === "github.com" ? "https://api.github.com" : host.endsWith(".ghe.com") ? `https://api.${host}` : `https://${host}/api/v3`;
  return `${base}/repos${pathname}`;
}

interface Saved {
  version: 1;
  repository: string;
  branch: string;
  commit: string | null;
  checkedAt: string | null;
  /** The repository was read with a token. */
  needsToken: boolean;
  /** Encrypted, as base64. */
  token?: string;
  /** What the settings file of an added product says at `commit`. */
  definition?: Product;
}

export interface SourceOptions {
  /** The file it is kept in. null: nowhere, for the source of one deployment, whose record says where that is. */
  path: string | null;
  box: SecretBox;
  fetchFn: typeof fetch;
  now(): Date;
  /** Until something else is saved. The commit (zeros: none) stands in until the branch has been read. */
  defaults: { repository: string; branch: string; commit: string; token?: string; needsToken?: boolean; definition?: Product };
  /** The public repository, for SourceView.isDefault. */
  standard: { repository: string; branch: string } | null;
  /** The repository has a settings file, which is read with every new commit. */
  added?: boolean;
  /** What messages call it, after "the". DraftMesh when left out; an added product says it in its settings file. */
  name?: string;
  /** Where people enter its token again. Its source settings when left out. */
  settings?: string;
}

export function createSource(opts: SourceOptions): Source {
  const { path, box, fetchFn, defaults, standard, added = false, name = "DraftMesh" } = opts;
  /** In messages, after "the". */
  const what = (): string => (added ? saved.definition?.name ?? "product" : name);
  let saved: Saved = {
    version: 1, repository: defaults.repository, branch: defaults.branch, checkedAt: null, needsToken: defaults.needsToken ?? false,
    ...(defaults.definition ? { definition: defaults.definition } : {}),
    commit: COMMIT.test(defaults.commit) && !/^0+$/.test(defaults.commit) ? defaults.commit : null,
  };
  let token = defaults.token;
  let problem: UserError | null = null;
  try {
    const found = path !== null && existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as Saved : null;
    if (found?.version === 1 && parseRepository(found.repository) === found.repository && BRANCH.test(found.branch)) {
      saved = { ...found, commit: found.commit && COMMIT.test(found.commit) ? found.commit : null };
      if (found.token && box.available()) token = box.decrypt(Buffer.from(found.token, "base64"));
    }
  } catch {
    // An unreadable file, or a token this computer can no longer decrypt: entered again when needed.
  }

  function keep(next: Saved, nextToken: string | undefined): void {
    const { token: _old, ...rest } = next;
    token = nextToken;
    if (path === null) return void (saved = rest);
    saved = nextToken && box.available() ? { ...rest, token: box.encrypt(nextToken).toString("base64") } : rest;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeAtomic(path, `${JSON.stringify(saved, null, 2)}\n`);
  }

  /** By host, from the first time that one answered. */
  const kinds = new Map<string, Host>();
  async function kindOf(repository: string): Promise<Host> {
    const { host } = new URL(repository);
    const known = isGithub(host) ? "github" : kinds.get(host);
    if (known) return known;
    // Without the token: nobody needs it to say what it is.
    const reply = await fetchFn(`https://${host}/api/v1/version`, { headers: { accept: "application/json", "user-agent": "draftmesh-deployer" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    const body = await reply.json().catch(() => null) as { version?: unknown; message?: unknown } | null;
    // It may be starting. What it is shows later.
    if (reply.status >= 500 || reply.status === 429) return "github";
    const kind = (reply.status === 200 && typeof body?.version === "string") || (reply.status === 403 && body?.message === SIGN_IN_FIRST) ? "forgejo" : "github";
    kinds.set(host, kind);
    return kind;
  }

  async function request(repository: string, rest: string, accept: string, withToken: string | undefined): Promise<Response> {
    const kind = await kindOf(repository);
    return fetchFn(`${apiOf(repository, kind)}/${rest}`, {
      headers: { accept, "user-agent": "draftmesh-deployer", ...(kind === "github" ? { "x-github-api-version": "2022-11-28" } : {}), ...(withToken ? { authorization: `Bearer ${withToken}` } : {}) },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  }

  /** One file as it is at a commit. */
  const file = async (repository: string, path: string, commit: string, withToken: string | undefined): Promise<Response> =>
    request(repository, `${await kindOf(repository) === "forgejo" ? "raw" : "contents"}/${path}?ref=${commit}`, "application/vnd.github.raw+json", withToken);

  async function newest(repository: string, branch: string, withToken: string | undefined): Promise<string> {
    const { host } = new URL(repository);
    let status: number;
    let body: { object?: { sha?: unknown }; commit?: { id?: unknown } } | null;
    try {
      const path = await kindOf(repository) === "forgejo" ? "branches" : "git/ref/heads";
      const reply = await request(repository, `${path}/${branch.split("/").map(encodeURIComponent).join("/")}`, "application/vnd.github+json", withToken);
      status = reply.status;
      body = await reply.json().catch(() => null) as typeof body;
    } catch {
      // Without the cause: it can quote a request header.
      throw refuse(`Could not reach ${host}.`, "Check the address and the internet connection. A server of your own has to be reachable from here, with a valid certificate.");
    }
    const sha = body?.object?.sha ?? body?.commit?.id;
    if (status === 200 && typeof sha === "string" && COMMIT.test(sha)) return sha;
    if (status === 401) throw refuse(`${host} did not accept the access token.`, "It may have expired. Create a new one and save it here.");
    if (status === 403 || status === 429) {
      throw refuse(`${host} refused the request.`, withToken
        ? "The access token may not read this repository, or there were too many requests. Check the token, or try again in an hour."
        : "There may have been too many requests from your network. Try again in an hour, or save an access token.");
    }
    if (status === 404) {
      throw refuse(`There is no branch "${branch}" in this repository, or it is private.`, withToken
        ? "Check both names, and that the access token may read the contents of this repository."
        : "Check both names. A private repository also needs an access token.");
    }
    throw refuse(`${host} did not answer as GitHub or Forgejo does.`, "Check the address. If it is right, try again in a few minutes.");
  }

  /** What an added product needs to know besides the commit. The one of another product is refused: its servers could not be updated with it. */
  async function definitionAt(repository: string, commit: string, withToken: string | undefined): Promise<{ definition?: Product }> {
    if (!added) return {};
    if (saved.definition && saved.commit === commit && saved.repository === repository) return { definition: saved.definition };
    let reply: Response;
    let json: string;
    try {
      reply = await file(repository, MANIFEST, commit, withToken);
      json = await reply.text();
    } catch {
      throw refuse(`Could not reach ${new URL(repository).host}.`, "Check the internet connection, then try again.");
    }
    if (reply.status === 404) {
      throw refuse(`This repository has no ${MANIFEST}.`, `The Deployer reads there how to install a product. Its developers can add the file, as the guide about products describes.`);
    }
    if (reply.status !== 200) throw refuse(`${MANIFEST} could not be read.`, "Try again in a few minutes.");
    let definition: Product;
    try {
      if (json.length > MANIFEST_LENGTH) throw new InvalidProduct("It is too long.");
      definition = readManifest(json);
    } catch (error) {
      if (!(error instanceof InvalidProduct)) throw error;
      throw new DeployError({ title: `${MANIFEST} in this repository can't be used.`, hint: "Its developers have to correct the file. The details say what is wrong.", detail: error.message });
    }
    if (saved.definition && definition.id !== saved.definition.id) {
      throw refuse(`This repository holds another product: ${definition.name}.`, `Choose a repository of ${saved.definition.name}, or add the other one as a product of its own.`);
    }
    return { definition };
  }

  /** Every entry of a list that GitHub gives in pages. "closed": this token may not read it. null: it can't be had, or not all of it. */
  async function listed({ repository, token: withToken }: Release, rest: string, key: string): Promise<Record<string, unknown>[] | "closed" | null> {
    const all: Record<string, unknown>[] = [];
    for (let page = 1; page <= PAGES; page++) {
      const reply = await request(repository, `${rest}${rest.includes("?") ? "&" : "?"}per_page=${PAGE}&page=${page}`, "application/vnd.github+json", withToken);
      // Too many requests are a 403 too, and say nothing about the token.
      if ((reply.status === 403 && reply.headers.get("x-ratelimit-remaining") !== "0" && !reply.headers.has("retry-after")) || reply.status === 404) return "closed";
      const body = await reply.json() as Record<string, unknown>;
      const found = body[key];
      if (reply.status !== 200 || !Array.isArray(found) || typeof body.total_count !== "number") return null;
      all.push(...found as Record<string, unknown>[]);
      if (all.length >= body.total_count) return all;
      if (found.length === 0) return null;
    }
    return null;
  }

  /** How many commits `to` has that `from` has not, at a Forgejo. */
  async function commitsBetween(repository: string, from: string, to: string, withToken: string | undefined): Promise<number | null> {
    const reply = await request(repository, `compare/${from}...${to}`, "application/json", withToken);
    const { total_commits: count } = await reply.json() as { total_commits?: unknown };
    return reply.status === 200 && typeof count === "number" ? count : null;
  }

  /** Forgejo keeps every check as a status, those of its own Actions too. */
  async function forgejoChecks({ repository, commit, token: withToken }: Release): Promise<Checks[] | null> {
    const all: Checks[] = [];
    // Its total counts only the page, and its administrator decides how long a page is.
    for (let page = 1; page <= 2 * PAGES; page++) {
      const reply = await request(repository, `commits/${commit}/status?page=${page}&limit=50`, "application/json", withToken);
      const body = await reply.json() as { statuses?: { status?: unknown }[] | null };
      if (reply.status !== 200 || body.statuses === undefined) return null;
      if (!body.statuses?.length) return all;
      all.push(...body.statuses.map(({ status }): Checks => (status === "success" ? "passed" : status === "pending" ? "running" : status === "skipped" ? "none" : "failed")));
    }
    return null;
  }

  async function githubChecks(release: Release): Promise<Checks[] | null> {
    const statuses = await listed(release, `commits/${release.commit}/status`, "statuses");
    if (!Array.isArray(statuses)) return null;
    // GitHub lets no fine-grained token read the checks of a private repository, but the runs of GitHub Actions.
    let runs = await listed(release, `commits/${release.commit}/check-runs?filter=latest`, "check_runs");
    if (runs === "closed") runs = await listed(release, `actions/runs?head_sha=${release.commit}`, "workflow_runs");
    if (!Array.isArray(runs)) return null;
    return [
      ...statuses.map(({ state }): Checks => (state === "success" ? "passed" : state === "pending" ? "running" : "failed")),
      ...runs.map(({ status, conclusion }): Checks =>
        (status !== "completed" ? "running" : conclusion === "success" ? "passed" : conclusion === "skipped" || conclusion === "neutral" ? "none" : "failed")),
    ];
  }

  const tokenState = (): SourceView["token"] => (!saved.needsToken ? "none" : token ? "saved" : "missing");
  const askAgain = (): DeployError => refuse("The access token for the repository is not here any more.", `Open ${opts.settings ?? `the ${what()} source settings`} and enter it again.`);

  // One at a time, so that a slow look at the old branch can't write over a new choice.
  let last: Promise<unknown> = Promise.resolve();
  const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
    const mine = last.then(work);
    last = mine.catch(() => undefined);
    return mine;
  };

  return {
    view: () => ({
      repository: saved.repository, branch: saved.branch, commit: saved.commit, checkedAt: saved.checkedAt, problem, token: tokenState(),
      isDefault: standard !== null && saved.repository.toLowerCase() === standard.repository.toLowerCase() && saved.branch === standard.branch,
    }),

    latest: () => ({ repository: saved.repository, branch: saved.branch, commit: saved.commit, ...(saved.definition ? { definition: saved.definition } : {}) }),

    release() {
      if (tokenState() === "missing") throw askAgain();
      if (!saved.commit) {
        throw new DeployError(problem ?? { title: `The ${what()} source has not been read yet.`, hint: `Open the ${what()} source settings and check for a new version.` });
      }
      return { repository: saved.repository, branch: saved.branch, commit: saved.commit, ...(token ? { token } : {}), ...(saved.definition ? { definition: saved.definition } : {}) };
    },

    save: (input) => inTurn(async () => {
      const repository = parseRepository(input.repository);
      const branch = input.branch.trim();
      const given = input.token?.trim();
      const fields = {
        ...(repository ? {} : { repository: "Enter owner/name, or the whole address, such as https://git.example.com/owner/name." }),
        ...(BRANCH.test(branch) ? {} : { branch: "Enter the name of a branch, such as main." }),
        ...(given && !/^[\x21-\x7e]{1,1000}$/.test(given) ? { token: "An access token has no spaces." } : {}),
        // They would break the one line it is passed on in.
        ...(given && /['\\]/.test(given) ? { token: "This does not look like an access token." } : {}),
      };
      if (!repository || Object.keys(fields).length > 0) throw new InvalidSource(fields);
      // A token is never sent to another repository than the one it was entered for.
      const next = given === undefined ? (repository === saved.repository ? token : undefined) : given || undefined;
      if (given === undefined && repository === saved.repository && tokenState() === "missing") throw new InvalidSource({ token: "Enter the access token again." });
      const commit = await newest(repository, branch, next);
      const definition = await definitionAt(repository, commit, next);
      keep({ version: 1, repository, branch, commit, ...definition, checkedAt: opts.now().toISOString(), needsToken: next !== undefined }, next);
      problem = null;
    }),

    check: () => inTurn(async () => {
      try {
        if (tokenState() === "missing") throw askAgain();
        const commit = await newest(saved.repository, saved.branch, token);
        const definition = await definitionAt(saved.repository, commit, token);
        keep({ ...saved, commit, ...definition, checkedAt: opts.now().toISOString() }, token);
        problem = null;
      } catch (error) {
        problem = error instanceof DeployError ? error.user
          : { title: "The newest version could not be saved.", hint: "Check that the disk is not full, then try again." };
      }
    }),

    async hasDeployer({ repository, commit, token: withToken }) {
      try {
        const reply = await file(repository, "Dockerfile", commit, withToken);
        return reply.status === 200 ? /^FROM \S+ AS deployer$/m.test(await reply.text()) : reply.status === 404 ? false : null;
      } catch {
        return null;
      }
    },

    async isAhead({ repository, commit: head, token: withToken }, commit) {
      try {
        if (await kindOf(repository) === "forgejo") {
          const [more, less] = await Promise.all([commitsBetween(repository, commit, head, withToken), commitsBetween(repository, head, commit, withToken)]);
          return more === null || less === null ? null : more > 0 && less === 0;
        }
        const reply = await request(repository, `compare/${commit}...${head}?per_page=1`, "application/vnd.github+json", withToken);
        const { status } = await reply.json() as { status?: unknown };
        return reply.status === 200 && typeof status === "string" ? status === "ahead" : null;
      } catch {
        return null;
      }
    },

    async checks(release) {
      try {
        const states = await (await kindOf(release.repository) === "forgejo" ? forgejoChecks : githubChecks)(release);
        if (!states) return "unreadable";
        return (["failed", "running", "passed"] as const).find((state) => states.includes(state)) ?? "none";
      } catch {
        return "unreadable";
      }
    },
  };
}
