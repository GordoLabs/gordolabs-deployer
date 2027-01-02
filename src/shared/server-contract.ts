// What the pages of a Deployer server can do beyond DeployerApi: who may use it, and what they did.
import type { DeploymentView, Environment, Result, TargetId } from "./contract";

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
  /** The AI tool that did it for them. */
  app?: string;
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
  /** An owner has shown that they have a copy of the key. Says nothing about a key that is kept apart. */
  keyCopied: boolean;
  sessionHours: number;
  idleMinutes: number;
}

/**
 * "look": the repository could not be read. "moved": there is a newer version than the one that was asked for. "build":
 * it could not be built. "start": it did not start, and the one before runs again. "silent": the machine did not react.
 */
export const UPDATE_PROBLEMS = ["look", "moved", "build", "start", "silent"] as const;

/** The version of this server, and what is known about a newer one. */
export interface Updates {
  repository: string;
  branch: string;
  commit: string;
  /** null: nobody has looked yet. */
  newest: string | null;
  checkedAt: string | null;
  problem: (typeof UPDATE_PROBLEMS)[number] | null;
  /** "asked": the machine has not reacted yet. "building": this version still works. "starting": it is being replaced. */
  state: "idle" | "asked" | "building" | "starting";
}

/** A deployment that somebody's app has sent here. It does nothing until an owner accepts it. */
export interface Arrival {
  id: string;
  domain: string;
  /** The product's name. */
  product: string;
  target: TargetId;
  /** The server's internet address. */
  address: string;
  at: string;
}

/** What a person lets an AI tool do. "change" includes looking. */
export type AppAccess = "look" | "change";

/** An AI tool that works here for somebody. */
export interface ConnectedApp {
  id: string;
  /** What it calls itself. */
  name: string;
  /** Where the approval went: a site, or "localhost" for an app on the person's own computer. */
  host: string;
  /** Whose access it uses. */
  person: string;
  access: AppAccess;
  connectedAt: string;
  lastUsedAt: string | null;
  /** Then the person has to approve it again. */
  endsAt: string;
}

export interface AiTools {
  /** An owner has turned them on. */
  on: boolean;
  /** What people enter in their AI tool. */
  address: string;
  /** Only tools that reach this server from one of these can connect. Empty: from everywhere. */
  networks: string[];
  /** Everyone's for an owner, otherwise only one's own. */
  apps: ConnectedApp[];
}

/** How one deployment updates when a CI server asks for it after its tests. */
export interface AutoUpdates {
  /** Where the CI server sends the request. */
  address: string;
  /** Only a CI server that reaches this Deployer from one of these can ask. Empty: from everywhere. */
  networks: string[];
  /** null: nobody can ask. `environment`: the deployment's label when the key was made. */
  key: { madeAt: string; madeBy: string; lastUsedAt: string | null; environment: Environment | null } | null;
  /** It deploys by itself. Otherwise each plan waits for a person. */
  alone: boolean;
  /** It was asked, and waits for the checks or for other work to end. */
  waiting: boolean;
  /** What the last request led to. `why`: for a plan that waits or an update that did not happen. */
  last: { at: string; state: "current" | "deploying" | "waits" | "stopped"; commit: string | null; why: string | null } | null;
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
  /** The key that everything here is encrypted with, for an owner to keep somewhere else. */
  copyKey(): Promise<Result<{ key: string }>>;
  /** Takes what the owner saved, to be sure that it is the key. */
  confirmKey(key: string): Promise<Result<null>>;
  /** null: this server can't update itself. */
  updates(): Promise<Result<Updates | null>>;
  checkUpdates(): Promise<Result<null>>;
  /** Installs this commit, if it is still the newest. The server restarts, and nobody is signed out. */
  updateDeployer(commit: string): Promise<Result<null>>;
  /** Deployments that wait for an owner. Owners only, like the other calls about moves. */
  arrivals(): Promise<Result<Arrival[]>>;
  /** Makes a code that lets the app send one deployment here. It is shown once, and works once until then. */
  makeMoveCode(): Promise<Result<{ code: string; until: string }>>;
  /** From now on the deployment is managed here, and not in the app any more. */
  acceptMove(id: string): Promise<Result<{ deployment: string }>>;
  refuseMove(id: string): Promise<Result<null>>;
  aiTools(): Promise<Result<AiTools>>;
  /** Owners only. "off" disconnects every tool. */
  setAiTools(state: "on" | "off"): Promise<Result<null>>;
  /** One's own; an owner can disconnect anybody's. */
  disconnectApp(id: string): Promise<Result<null>>;
  /** About a deployment, by its id. */
  autoUpdates(id: string): Promise<Result<AutoUpdates>>;
  /** Owners only. Makes the key with which a CI server asks for updates of this deployment. It is shown once, and the one before stops working. */
  makeCiKey(id: string): Promise<Result<{ key: string }>>;
  /** Owners only. */
  removeCiKey(id: string): Promise<Result<null>>;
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
