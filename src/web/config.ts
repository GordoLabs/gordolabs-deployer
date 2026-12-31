// The settings of a Deployer server, all from environment variables. Those it shares with DraftMesh
// have the same names, so that the same Terraform configuration and the same sign-in settings fit both.
import { resolve } from "node:path";
import { parseAuthProviderConfig } from "../auth/auth-config";
import { isLoopbackHostname } from "../auth/request-gates";
import type { OidcProviderConfig, WorkosProviderConfig } from "../auth/providers/external-types";
import { parseRepository } from "../engine/source";
import { isNetwork } from "../shared/networks";
import { RELEASE_BRANCH, RELEASE_REPOSITORY } from "../shared/release";

/** Something the person who runs the server has to put right. The message is all they need. */
export class ConfigProblem extends Error {}

export type Auth =
  | { kind: "builtin" }
  | { kind: "oidc"; config: OidcProviderConfig }
  | { kind: "workos"; config: WorkosProviderConfig };

export interface WebConfig {
  bind: string;
  /** 0: any free one. */
  port: number;
  /** null: the loopback address it listens on. */
  publicOrigin: string | null;
  trustedProxy: boolean;
  /** Empty: every address may try to sign in. */
  allowedNetworks: string[];
  /** The folder for everything it keeps. */
  data: string;
  /** Holds the key that saved credentials are encrypted with. null: a file of its own in `data`. */
  keyFile: string | null;
  /** The key is lost for good: start with another one, although records here can't be read with it. */
  newKey: boolean;
  source: { repository: string; branch: string };
  auth: Auth;
  /** How long a sign-in lasts at most, and without anybody doing anything. */
  session: { hours: number; idleMinutes: number };
  /** The email address of someone who can't sign in any more: the server prints a link for them when it starts. */
  resetSignIn: string | null;
  /** The folder where the machine takes notes about updates of this server. null: it offers none. */
  updates: string | null;
}

export function readConfig(env: NodeJS.ProcessEnv, cwd: string): WebConfig {
  const text = (name: string): string | null => env[name]?.trim() || null;
  const flag = (name: string): boolean => {
    const value = text(name)?.toLowerCase();
    if (value === undefined || ["false", "0", "no"].includes(value)) return false;
    if (["true", "1", "yes"].includes(value)) return true;
    throw new ConfigProblem(`${name} must be true or false.`);
  };

  const whole = (name: string, fallback: number, least: number, most: number): number => {
    const value = Number(text(name) ?? fallback);
    if (!Number.isInteger(value) || value < least || value > most) throw new ConfigProblem(`${name} must be a whole number from ${least} to ${most}.`);
    return value;
  };

  const bind = text("DRAFTMESH_BIND") ?? "127.0.0.1";
  const port = whole("DRAFTMESH_PORT", 4400, 0, 65535);

  const origin = text("DRAFTMESH_PUBLIC_ORIGIN");
  let publicOrigin: string | null = null;
  if (origin) {
    const url = URL.canParse(origin) ? new URL(origin) : null;
    if (!url || url.origin === "null" || origin.replace(/\/$/, "") !== url.origin) {
      throw new ConfigProblem("DRAFTMESH_PUBLIC_ORIGIN must be the address people open, such as https://deploy.example.com, with nothing after the name.");
    }
    // Cloud credentials are typed into these pages.
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopbackHostname(url.hostname))) {
      throw new ConfigProblem("DRAFTMESH_PUBLIC_ORIGIN must start with https://. Plain http works only for localhost.");
    }
    publicOrigin = url.origin;
  } else if (!isLoopbackHostname(bind)) {
    throw new ConfigProblem("Set DRAFTMESH_PUBLIC_ORIGIN to the https address people open the Deployer at.");
  }

  const allowedNetworks = (text("DRAFTMESH_DEPLOYER_ALLOWED_NETWORKS") ?? "").split(/[\s,]+/).filter(Boolean);
  const wrong = allowedNetworks.find((network) => !isNetwork(network));
  if (wrong !== undefined) throw new ConfigProblem(`DRAFTMESH_DEPLOYER_ALLOWED_NETWORKS: "${wrong}" is not an address or a range such as 203.0.113.0/24.`);

  const named = text("DRAFTMESH_DEPLOYER_REPOSITORY");
  const repository = named ? parseRepository(named) : RELEASE_REPOSITORY;
  if (!repository) throw new ConfigProblem("DRAFTMESH_DEPLOYER_REPOSITORY must be a repository such as https://github.example.com/owner/name.");

  const keyFile = text("DRAFTMESH_DEPLOYER_KEY_FILE");
  return {
    bind, port, publicOrigin, allowedNetworks,
    trustedProxy: flag("DRAFTMESH_TRUSTED_PROXY"),
    data: resolve(cwd, text("DRAFTMESH_DEPLOYER_DATA") ?? "."),
    keyFile: keyFile && resolve(cwd, keyFile),
    newKey: flag("DRAFTMESH_DEPLOYER_NEW_KEY"),
    source: { repository, branch: text("DRAFTMESH_DEPLOYER_BRANCH") ?? RELEASE_BRANCH },
    auth: readAuth(env, text("DRAFTMESH_AUTH_PROVIDER") ?? "builtin"),
    session: { hours: whole("DRAFTMESH_DEPLOYER_SESSION_HOURS", 12, 1, 168), idleMinutes: whole("DRAFTMESH_DEPLOYER_IDLE_MINUTES", 60, 5, 1440) },
    resetSignIn: text("DRAFTMESH_DEPLOYER_RESET_SIGN_IN"),
    updates: text("DRAFTMESH_DEPLOYER_UPDATES"),
  };
}

function readAuth(env: NodeJS.ProcessEnv, kind: string): Auth {
  try {
    switch (kind) {
      case "builtin": return { kind };
      case "oidc": return { kind, config: parseAuthProviderConfig({}, env, kind).oidc! };
      case "workos": return { kind, config: parseAuthProviderConfig({}, env, kind).workos! };
    }
  } catch (error) {
    throw new ConfigProblem(error instanceof Error ? error.message : String(error));
  }
  // "none" would let anyone who can reach it use the cloud accounts.
  throw new ConfigProblem("DRAFTMESH_AUTH_PROVIDER must be builtin, oidc or workos.");
}
