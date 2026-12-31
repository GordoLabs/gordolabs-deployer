// How a deployment travels from the app to a Deployer server. The server makes a code: an address, a public key
// that exists for this one move, and a secret. The app encrypts to that key, so that only this server can read what
// it sends, also when something between them opens https. The secret goes into the key and is never sent, so
// that only somebody who was given the code can send anything at all.
import { createCipheriv, createDecipheriv, createHmac, createPublicKey, diffieHellman, generateKeyPairSync, randomBytes, timingSafeEqual, type KeyObject } from "node:crypto";
import { isLoopbackHostname } from "../auth/request-gates";

const PREFIX = "move1.";
const IV = 12;
const TAG = 16;
const KEY = 32;
/** What comes before the 32 bytes of an X25519 public key in its DER form. */
const DER = Buffer.from("302a300506032b656e032100", "hex");
export const MOVE_ID = /^[A-Za-z0-9_-]{22}$/;

export interface MoveCode {
  /** The server's address, such as "https://deploy.example.com". */
  origin: string;
  id: string;
  publicKey: Buffer;
  secret: Buffer;
}

export const newMoveId = (): string => randomBytes(16).toString("base64url");
const raw = (key: KeyObject): Buffer => key.export({ type: "spki", format: "der" }).subarray(-KEY);
const publicFrom = (bytes: Buffer): KeyObject => createPublicKey({ key: Buffer.concat([DER, bytes]), format: "der", type: "spki" });

export function createMoveKey(origin: string): { code: MoveCode; privateKey: KeyObject } {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  return { code: { origin, id: newMoveId(), publicKey: raw(publicKey), secret: randomBytes(KEY) }, privateKey };
}

export const writeCode = ({ origin, id, publicKey, secret }: MoveCode): string =>
  PREFIX + Buffer.from(JSON.stringify([origin, id, publicKey.toString("base64url"), secret.toString("base64url")])).toString("base64url");

/** null: not a code, or one for an address that nothing secret may be sent to. */
export function readCode(text: string): MoveCode | null {
  const code = text.replace(/\s+/g, "");
  if (!code.startsWith(PREFIX) || code.length > 2000) return null;
  try {
    const parts = JSON.parse(Buffer.from(code.slice(PREFIX.length), "base64url").toString("utf8")) as unknown;
    if (!Array.isArray(parts) || parts.length !== 4 || !parts.every((part) => typeof part === "string")) return null;
    const [origin, id, key, secret] = parts as [string, string, string, string];
    const url = new URL(origin);
    const safe = url.protocol === "https:" || (url.protocol === "http:" && isLoopbackHostname(url.hostname));
    const [publicKey, shared] = [Buffer.from(key, "base64url"), Buffer.from(secret, "base64url")];
    if (!safe || url.origin !== origin || !MOVE_ID.test(id) || publicKey.length !== KEY || shared.length !== KEY) return null;
    return { origin, id, publicKey, secret: shared };
  } catch {
    return null;
  }
}

/** Every part with its length, so that no two different lists give the same bytes. */
function mac(key: Buffer, ...parts: (string | Buffer)[]): Buffer {
  const hmac = createHmac("sha256", key);
  for (const part of parts) {
    const bytes = Buffer.from(part as string);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    hmac.update(length).update(bytes);
  }
  return hmac.digest();
}

type Parties = Pick<MoveCode, "origin" | "id" | "publicKey" | "secret">;
const keyFor = ({ origin, id, publicKey, secret }: Parties, shared: Buffer, sender: Buffer): Buffer => mac(secret, "gordolabs-deployer move 1", shared, sender, publicKey, origin, id);

/** The app's side. */
export function sealFor(code: MoveCode, plain: string): Buffer {
  const mine = generateKeyPairSync("x25519");
  const sender = raw(mine.publicKey);
  const key = keyFor(code, diffieHellman({ privateKey: mine.privateKey, publicKey: publicFrom(code.publicKey) }), sender);
  const iv = randomBytes(IV);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const sealed = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([sender, iv, cipher.getAuthTag(), sealed]);
}

/** The server's side. Throws when it was not made with this code, or was changed on the way. */
export function unseal(code: MoveCode, privateKey: KeyObject, sealed: Buffer): string {
  if (sealed.length < KEY + IV + TAG) throw new Error("Too short");
  const sender = sealed.subarray(0, KEY);
  const key = keyFor(code, diffieHellman({ privateKey, publicKey: publicFrom(sender) }), sender);
  const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(KEY, KEY + IV), { authTagLength: TAG });
  decipher.setAuthTag(sealed.subarray(KEY + IV, KEY + IV + TAG));
  return Buffer.concat([decipher.update(sealed.subarray(KEY + IV + TAG)), decipher.final()]).toString("utf8");
}

// --- Asking about a move ----------------------------------------------------

/** Both sides keep this one after the move has started. It proves who asks and who answers, and opens nothing. */
export const talkKey = ({ secret }: Pick<MoveCode, "secret">): string => mac(secret, "gordolabs-deployer talk 1").toString("base64url");
export const proofOf = (talk: string, ...parts: string[]): string => mac(Buffer.from(talk, "base64url"), ...parts).toString("base64url");
export function isProof(given: unknown, talk: string, ...parts: string[]): boolean {
  if (typeof given !== "string") return false;
  const [a, b] = [Buffer.from(given, "base64url"), Buffer.from(proofOf(talk, ...parts), "base64url")];
  return a.length === b.length && timingSafeEqual(a, b);
}

export const ASKS = ["look", "send", "cancel"] as const;
export type Ask = (typeof ASKS)[number];
/**
 * "open": the server waits for the deployment. "waiting": it has it, and an owner has to accept it. "accepted": it is
 * the server's now. "refused" and "canceled": it will never be. "unknown": the server has not heard of it, or the
 * code ran out before anything was sent.
 */
export const MOVE_STATES = ["open", "waiting", "accepted", "refused", "canceled", "unknown"] as const;
export type MoveState = (typeof MOVE_STATES)[number];
export interface MoveAnswer {
  state: MoveState;
  /** Why it was refused. */
  error?: { title: string; hint: string };
}
