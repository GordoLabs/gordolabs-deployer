// How the app signs in to Google Cloud: with the key file of a service account, or without one. Then Google trusts a key that the
// app made, of which it only ever gets the public half (Workload Identity Federation), and lets its holder act as the service account.
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync } from "node:crypto";
import { SignJWT, importPKCS8 } from "jose";
import type { GoogleKey } from "../shared/contract";
import type { DeployError, StoredCredentials } from "../shared/internal";
import { GOOGLE_ISSUER, GOOGLE_SUBJECT } from "../shared/google";
import { credentialsFor, fail, requestJson, type Reply } from "./common";

const VENDOR = "Google Cloud";
/** Always this address: the file names one too, and a tampered file must not choose where a signed token goes. */
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const SCOPE = "https://www.googleapis.com/auth/cloud-platform";

interface ServiceAccount {
  type: "service_account";
  project_id: string;
  client_email: string;
  private_key: string;
  private_key_id?: string;
  token_uri: string;
}

function parseKey(json: string): ServiceAccount {
  let raw: Record<string, unknown> | null = null;
  try {
    raw = JSON.parse(json) as Record<string, unknown> | null;
  } catch {
    // Handled below, without the parser's message: it can quote the file.
  }
  const text = (field: string): string => (typeof raw?.[field] === "string" ? (raw[field] as string) : "");
  if (text("type") !== "service_account" || !text("project_id") || !text("client_email") || !text("private_key")) {
    throw fail(
      "This is not a Google Cloud service account key.",
      "In Google Cloud, open the service account, choose Keys, add a new key of type JSON, and pick the file it downloads. If Google Cloud refuses to create a key, your organization's policy blocks them: choose to connect without a key file.",
    );
  }
  return {
    type: "service_account",
    project_id: text("project_id"),
    client_email: text("client_email"),
    private_key: text("private_key"),
    ...(text("private_key_id") ? { private_key_id: text("private_key_id") } : {}),
    token_uri: TOKEN_URL,
  };
}

interface Federated { projectId: string; serviceAccount: string; /** From "projects/" on. */ provider: string; privateKey: string }

function parseFederated({ identityProvider, serviceAccount, privateKey }: { identityProvider: string; serviceAccount: string; privateKey: string }): Federated {
  const provider = /^(?:https:|)(?:\/\/iam\.googleapis\.com\/|)(projects\/\d+\/locations\/global\/workloadIdentityPools\/[a-z0-9-]+\/providers\/[a-z0-9-]+)$/.exec(identityProvider.trim())?.[1];
  if (!provider) {
    throw fail(
      "This is not the address of an identity provider.",
      "In Google Cloud, open the provider in your identity pool, and copy the address under Default audience. It starts with https://iam.googleapis.com/projects/ and ends with the name of the provider.",
    );
  }
  const email = serviceAccount.trim().toLowerCase();
  const projectId = /^[a-z0-9-]+@([a-z][a-z0-9-]+)\.iam\.gserviceaccount\.com$/.exec(email)?.[1];
  if (!projectId) {
    throw fail("This is not the email address of a service account.", "Copy it from the service accounts page. It looks like deployer@my-project.iam.gserviceaccount.com.");
  }
  return { projectId, serviceAccount: email, provider, privateKey };
}

/** What the saved details are, whichever way they sign in. */
function read(credentials: StoredCredentials): { file: ServiceAccount } | { file: null; federated: Federated } {
  const saved = credentialsFor(credentials, "gcp");
  return "serviceAccountJson" in saved ? { file: parseKey(saved.serviceAccountJson) } : { file: null, federated: parseFederated(saved) };
}

export function projectOf(credentials: StoredCredentials): string {
  const how = read(credentials);
  return how.file ? how.file.project_id : how.federated.projectId;
}

/** For Terraform, which signs in with a key file itself. Without one it gets a token: see accessToken(). */
export function keyFileOf(credentials: StoredCredentials): string | null {
  const { file } = read(credentials);
  return file && JSON.stringify(file);
}

/** Output is read line by line, so each line of the key counts on its own. */
export const formsOf = (privateKey: string): string[] =>
  [privateKey, JSON.stringify(privateKey).slice(1, -1), ...privateKey.split("\n").filter((line) => line.length >= 16 && !line.startsWith("-----"))];

export function secretsOf(credentials: StoredCredentials): string[] {
  const saved = credentialsFor(credentials, "gcp");
  if (!("serviceAccountJson" in saved)) return formsOf(saved.privateKey);
  const key = parseKey(saved.serviceAccountJson);
  return [saved.serviceAccountJson, JSON.stringify(key), ...formsOf(key.private_key)];
}

// --- The app's own key -------------------------------------------------------

export const newGoogleKey = (): string => generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;

const publicHalf = (privateKey: string): { kid: string; n: string; e: string } => {
  const { n, e } = createPublicKey(createPrivateKey(privateKey)).export({ format: "jwk" }) as { n: string; e: string };
  return { kid: createHash("sha256").update(JSON.stringify({ e, kty: "RSA", n })).digest("base64url"), n, e };
};

/** What the user gives Google: nothing in it is secret. */
export const publicGoogleKey = (privateKey: string): GoogleKey => ({
  fileName: "deployer-public-key.json",
  json: `${JSON.stringify({ keys: [{ kty: "RSA", use: "sig", alg: "RS256", ...publicHalf(privateKey) }] }, null, 2)}\n`,
});

// --- Tokens ------------------------------------------------------------------

export const reasonsOf = ({ body }: Reply): (string | undefined)[] => {
  const error = (body?.error ?? {}) as { details?: { reason?: string }[]; errors?: { reason?: string }[] };
  return [...(error.details ?? []), ...(error.errors ?? [])].map((e) => e.reason);
};
export const isTurnedOff = (reply: Reply): boolean => reasonsOf(reply).some((r) => r === "SERVICE_DISABLED" || r === "accessNotConfigured");

const unwell = (status: number): DeployError => fail(`Google Cloud answered with an error (${status}).`, "Wait a minute, then try again.");
const wrongClock = (): DeployError =>
  fail("Google Cloud refused the sign-in because this computer's clock is wrong.", "Set the date and time to update automatically, then try again.");

async function sign(privateKey: string, kid: string | undefined, claims: Record<string, unknown>, { issuer, audience, subject, from, until }: {
  issuer: string; audience: string; subject?: string; from: number; until: number;
}): Promise<string> {
  const jwt = new SignJWT(claims).setProtectedHeader({ alg: "RS256", typ: "JWT", ...(kid ? { kid } : {}) })
    .setIssuer(issuer).setAudience(audience).setIssuedAt(from).setExpirationTime(until);
  return (subject ? jwt.setSubject(subject) : jwt).sign(await importPKCS8(privateKey, "RS256"));
}

async function withFile(fetchFn: typeof fetch, key: ServiceAccount): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  let assertion: string;
  try {
    assertion = await sign(key.private_key, key.private_key_id, { scope: SCOPE }, { issuer: key.client_email, audience: TOKEN_URL, from: now, until: now + 3600 });
  } catch {
    throw fail("The service account key file is damaged.", "Create a new JSON key for the service account in Google Cloud, and pick that file.");
  }
  const { status, body } = await requestJson(fetchFn, VENDOR, TOKEN_URL, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
  });
  if (status === 200 && typeof body?.access_token === "string") return body.access_token;
  if (status >= 500 || status === 429) throw unwell(status);
  if (/short-lived|iat and exp/i.test(String(body?.error_description ?? ""))) throw wrongClock();
  throw fail(
    "Google Cloud did not accept this service account key.",
    "The key or its service account may have been deleted or turned off, or your organization's policy may block service account keys. Create a new JSON key and connect again, or connect without a key file.",
  );
}

const apiOff = (name: string): DeployError =>
  fail(`The ${name} is turned off in this Google Cloud project.`, "Use the button that turns on the services for signing in, wait a minute, then try again.");

/** Why Google did not take the app's own token. Its words are in no reference, so what is not known here goes along as the detail. */
function exchangeError(reply: Reply): DeployError {
  const { status, body } = reply;
  if (isTurnedOff(reply)) return apiOff("Security Token Service API");
  if (status >= 500 || status === 429) return unwell(status);
  const said = String(body?.error_description ?? "").replace(/eyJ[\w.-]+/g, "…").slice(0, 300);
  if (/stale|expired|issued at|in the future/i.test(said)) return wrongClock();
  if (body?.error === "invalid_target") {
    return fail("Google Cloud does not know this identity provider.", "Copy the address under Default audience again. If you have just created the provider, or it was turned off, wait a minute after you turn it on.", said || undefined);
  }
  if (/audience/i.test(said)) return fail("The identity provider expects another audience.", "Open the provider in Google Cloud, and choose Default audience.", said);
  if (/attribute condition/i.test(said)) return fail("A condition of the identity provider turns the app away.", `Open the provider in Google Cloud, and take out the attribute condition, or let google.subject be ${GOOGLE_SUBJECT}.`, said);
  if (/signature|\bkeys?\b|jwk|issuer/i.test(said)) {
    return fail(
      "The identity provider does not have the app's public key.",
      `Open the provider in Google Cloud. Its issuer has to be ${GOOGLE_ISSUER}, and its JWK file the one you downloaded here last. Upload that file there again, wait a minute, then try again.`,
      said,
    );
  }
  return fail("Google Cloud did not accept this sign-in.", "Go through the steps for the identity pool again: the issuer, the public key file, the default audience and the mapping of google.subject.", said || undefined);
}

async function withoutFile(fetchFn: typeof fetch, { provider, serviceAccount, privateKey }: Federated): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const subjectToken = await sign(privateKey, publicHalf(privateKey).kid, {}, {
    issuer: GOOGLE_ISSUER, subject: GOOGLE_SUBJECT, audience: `https://iam.googleapis.com/${provider}`, from: now, until: now + 600,
  });
  const exchanged = await requestJson(fetchFn, VENDOR, "https://sts.googleapis.com/v1/token", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grantType: "urn:ietf:params:oauth:grant-type:token-exchange", audience: `//iam.googleapis.com/${provider}`, scope: SCOPE,
      requestedTokenType: "urn:ietf:params:oauth:token-type:access_token", subjectToken, subjectTokenType: "urn:ietf:params:oauth:token-type:jwt",
    }),
  });
  if (exchanged.status !== 200 || typeof exchanged.body?.access_token !== "string") throw exchangeError(exchanged);

  const reply = await requestJson(
    fetchFn, VENDOR, `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${encodeURIComponent(serviceAccount)}:generateAccessToken`,
    { method: "POST", headers: { authorization: `Bearer ${exchanged.body.access_token}`, "content-type": "application/json" }, body: JSON.stringify({ scope: [SCOPE], lifetime: "3600s" }) },
  );
  if (reply.status === 200 && typeof reply.body?.accessToken === "string") return reply.body.accessToken;
  if (isTurnedOff(reply)) throw apiOff("IAM Service Account Credentials API");
  if (reply.status === 403 || reply.status === 404) {
    throw fail(
      "The identity pool may not act as this service account.",
      `Open the pool in Google Cloud, choose Grant access, then service account impersonation. Pick the service account whose address you entered here, and let in only the identity whose subject is ${GOOGLE_SUBJECT}. Wait a few minutes, then try again.`,
    );
  }
  throw unwell(reply.status);
}

/** Good for an hour. */
export function accessToken(fetchFn: typeof fetch, credentials: StoredCredentials): Promise<string> {
  const how = read(credentials);
  return how.file ? withFile(fetchFn, how.file) : withoutFile(fetchFn, how.federated);
}
