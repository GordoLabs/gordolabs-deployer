// What the pages of a Deployer server can do beyond DeployerApi: who may use it, and what they did.
import type { DeploymentView, Result } from "./contract";

/**
 * "owner": deploys, and decides who else may. "admin": deploys. "waiting": signed in through the
 * organization, and an owner has not let them in yet. "off": may not sign in.
 */
export const ACCESS = ["owner", "admin", "waiting", "off"] as const;
export type Access = (typeof ACCESS)[number];
/** What an owner can give or take. */
export const GRANTS = ["owner", "admin", "off"] as const;
export type Grant = (typeof GRANTS)[number];

export interface Me {
  id: string;
  name: string;
  email: string | null;
  access: Access;
  /** Signs in with a password of this server, not at an identity provider. */
  password: boolean;
  /** Has set up an authenticator. null: the identity provider sees to that. */
  secondStep: boolean | null;
}

export interface People {
  people: Me[];
  /** Links nobody has used yet. */
  invites: { id: string; email: string; expiresAt: string }[];
}

export interface Activity {
  at: string;
  who: string;
  /** A method of DeployerApi or AdminApi. */
  action: string;
  /** The address or the person it was about. */
  about: string | null;
  ok: boolean;
  /** The address it was asked from. Absent for what the server did by itself, and in entries of older versions. */
  from?: string;
}

/** What an owner needs to judge how well this server is protected. */
export interface Security {
  signIn: "builtin" | "oidc" | "workos";
  /** Empty: every address can reach it. */
  networks: string[];
  /** Where the owner's own request came from. */
  address: string | null;
  /** A proxy passes requests on, and the server was not told to believe it. */
  proxyUnknown: boolean;
  /** The key for saved credentials is kept outside the data folder. */
  keyApart: boolean;
  sessionHours: number;
  idleMinutes: number;
}

export interface AdminApi {
  me(): Promise<Me>;
  /** Owners only, like the other calls about people. */
  people(): Promise<People>;
  /** Makes a link that lets the person with this address become an administrator. It is shown once. */
  invite(email: string): Promise<Result<{ link: string }>>;
  cancelInvite(id: string): Promise<Result<null>>;
  setAccess(id: string, grant: Grant): Promise<Result<null>>;
  /** Ends a person's password, authenticator and sessions, and makes a link to choose new ones. It is shown once. */
  resetSignIn(id: string): Promise<Result<{ link: string }>>;
  security(): Promise<Result<Security>>;
  /** Newest first. */
  activity(): Promise<Activity[]>;
}
export type AdminCall = keyof AdminApi;

/** What the server's answer to a DeployerApi call holds. */
export interface CallReply {
  value: unknown;
  /** A page of this server that leads to the one to open. It works once. */
  open?: string;
}

/** The first event of every connection, then one event per change. */
export type ServerEvent =
  | { type: "snapshot"; views: DeploymentView[] }
  | { type: "changed"; view: DeploymentView }
  | { type: "removed"; id: string };
