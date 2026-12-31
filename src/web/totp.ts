// The codes of an authenticator app: RFC 6238 with what every such app assumes (SHA-1, 30 seconds, six digits).
import { createHmac, randomBytes, randomInt } from "node:crypto";

const STEP_MS = 30_000;
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
/** No 0/O, 1/I/L or U: people copy these from paper. */
const READABLE = "23456789ABCDEFGHJKMNPQRSTVWXYZ";

/** 160 random bits, in the base32 that authenticator apps read. */
export function mintSecret(): string {
  let bits = "";
  for (const byte of randomBytes(20)) bits += byte.toString(2).padStart(8, "0");
  return bits.match(/.{5}/g)!.map((five) => BASE32[parseInt(five, 2)]!).join("");
}

function bytesOf(secret: string): Buffer {
  const bits = [...secret].map((char) => BASE32.indexOf(char).toString(2).padStart(5, "0")).join("");
  return Buffer.from((bits.match(/.{8}/g) ?? []).map((eight) => parseInt(eight, 2)));
}

export const stepAt = (now: number): number => Math.floor(now / STEP_MS);

export function codeAt(secret: string, step: number): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hash = createHmac("sha1", bytesOf(secret)).update(counter).digest();
  const at = hash[hash.length - 1]! & 15;
  return String((hash.readUInt32BE(at) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/** The step a code belongs to: this one, or the one before or after for a clock that is a little off. Only steps past `after`, so that no code works twice. */
export function stepOf(secret: string, code: string, now: number, after: number): number | null {
  const current = stepAt(now);
  return [current, current - 1, current + 1].find((step) => step > after && codeAt(secret, step) === code) ?? null;
}

/** What the QR code says. */
export const enrolmentUri = (secret: string, issuer: string, account: string): string =>
  `otpauth://totp/${encodeURIComponent(`${issuer}:${account}`)}?${new URLSearchParams({ secret, issuer }).toString().replaceAll("+", "%20")}`;

/** Ten codes for when the authenticator is gone, each about 78 random bits. */
export const mintRecoveryCodes = (): string[] => Array.from({ length: 10 }, () =>
  Array.from({ length: 16 }, () => READABLE[randomInt(READABLE.length)]!).join("").replace(/(.{4})(?=.)/g, "$1-"));

/** As it was typed: with or without spaces and dashes, in either case. */
export const plainCode = (typed: string): string => typed.replace(/[\s-]/g, "").toUpperCase();
