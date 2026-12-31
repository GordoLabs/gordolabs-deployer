import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isNetwork, networkCheck } from "../../src/shared/networks";
import { wordingFor } from "../../src/shared/wording";
import { createActivityLog } from "../../src/web/activity";
import { createBox, readKey } from "../../src/web/box";
import { openKey } from "../../src/web/key";
import { readConfig } from "../../src/web/config";
import { clientAddress } from "../../src/web/front";
import { codeAt, enrolmentUri, mintRecoveryCodes, mintSecret, plainCode, stepAt, stepOf } from "../../src/web/totp";
import { createUploads } from "../../src/web/uploads";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "deployer-web-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the settings of a Deployer server", () => {
  const read = (env: Record<string, string>) => readConfig({ DRAFTMESH_PUBLIC_ORIGIN: "https://deploy.example.com", ...env }, "/data");

  it("needs little: the address, and everything else has a default", () => {
    expect(read({ DRAFTMESH_BIND: "0.0.0.0" })).toEqual({
      bind: "0.0.0.0", port: 4400, publicOrigin: "https://deploy.example.com", trustedProxy: false, allowedNetworks: [], data: "/data", keyFile: null, newKey: false,
      source: { repository: "https://github.com/GordoLabs/draftmesh_oss", branch: "main" }, auth: { kind: "builtin" },
      session: { hours: 12, idleMinutes: 60 }, resetSignIn: null, updates: null,
    });
  });

  it("takes networks, a repository and a key file", () => {
    expect(read({
      DRAFTMESH_DEPLOYER_ALLOWED_NETWORKS: "203.0.113.0/24, 2001:db8::/32", DRAFTMESH_TRUSTED_PROXY: "true",
      DRAFTMESH_DEPLOYER_REPOSITORY: "https://github.example.com/tools/draftmesh.git", DRAFTMESH_DEPLOYER_BRANCH: "stable",
      DRAFTMESH_DEPLOYER_KEY_FILE: "/run/secrets/key",
    })).toMatchObject({
      allowedNetworks: ["203.0.113.0/24", "2001:db8::/32"], trustedProxy: true, keyFile: "/run/secrets/key",
      source: { repository: "https://github.example.com/tools/draftmesh", branch: "stable" },
    });
  });

  it.each([
    [{ DRAFTMESH_AUTH_PROVIDER: "none" }, /builtin, oidc or workos/],
    [{ DRAFTMESH_AUTH_PROVIDER: "oidc" }, /issuer/],
    [{ DRAFTMESH_PUBLIC_ORIGIN: "http://deploy.example.com" }, /https/],
    [{ DRAFTMESH_PUBLIC_ORIGIN: "https://deploy.example.com/app" }, /nothing after the name/],
    [{ DRAFTMESH_PUBLIC_ORIGIN: "", DRAFTMESH_BIND: "0.0.0.0" }, /DRAFTMESH_PUBLIC_ORIGIN/],
    [{ DRAFTMESH_DEPLOYER_ALLOWED_NETWORKS: "10.0.0.0/33" }, /10\.0\.0\.0\/33/],
    [{ DRAFTMESH_TRUSTED_PROXY: "maybe" }, /true or false/],
    [{ DRAFTMESH_PORT: "x" }, /DRAFTMESH_PORT/],
    [{ DRAFTMESH_DEPLOYER_SESSION_HOURS: "0" }, /from 1 to 168/],
    [{ DRAFTMESH_DEPLOYER_IDLE_MINUTES: "2.5" }, /whole number/],
  ])("refuses %o", (env, message) => {
    expect(() => read(env as Record<string, string>)).toThrow(message);
  });
});

describe("address ranges", () => {
  it("tells ranges from anything else", () => {
    expect(["203.0.113.7", "203.0.113.0/24", "2001:db8::/32", "0.0.0.0/0"].every(isNetwork)).toBe(true);
    expect(["", "example.com", "203.0.113.0/33", "203.0.113.0/", "1.2.3.4/8/9", "2001:db8::/129", "10.0.0"].some(isNetwork)).toBe(false);
  });

  it("matches both address families, and an IPv4 address in IPv6 clothes", () => {
    const allowed = networkCheck(["203.0.113.0/24", "2001:db8::/32", "198.51.100.7"]);
    expect(["203.0.113.200", "::ffff:203.0.113.1", "2001:db8::5", "198.51.100.7"].every(allowed)).toBe(true);
    expect(["203.0.114.1", "2001:db9::1", "198.51.100.8", "nonsense", ""].some(allowed)).toBe(false);
  });
});

describe("whose address a request comes from", () => {
  const from = (peer: string, forwarded: string | undefined, trusted: boolean) =>
    clientAddress({ socket: { remoteAddress: peer }, headers: { "x-forwarded-for": forwarded } } as never, trusted);

  it("believes only what its own proxy wrote", () => {
    expect(from("172.18.0.3", "203.0.113.9", true)).toBe("203.0.113.9");
    // The visitor sent the first one.
    expect(from("172.18.0.3", "10.0.0.1, 198.51.100.4", true)).toBe("198.51.100.4");
    expect(from("172.18.0.3", "8.8.8.8, 10.9.9.9", true)).toBe("10.9.9.9");
    expect(from("172.18.0.3", undefined, true)).toBeNull();
    expect(from("172.18.0.3", "203.0.113.9", false)).toBe("172.18.0.3");
    expect(from("198.51.100.4", "10.0.0.1", true)).toBe("198.51.100.4");
  });
});

describe("the key and what it encrypts", () => {
  it("makes a key once, for its owner only, and opens what it sealed", () => {
    const path = join(dir, "secret.key");
    const box = createBox(readKey(path, true));
    const secret = ["dop", "v1", "example"].join("_");
    const sealed = box.encrypt(secret);
    expect(sealed.includes(secret)).toBe(false);
    expect(createBox(readKey(path, true)).decrypt(sealed)).toBe(secret);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(box.encrypt(secret).equals(sealed)).toBe(false);
    sealed[sealed.length - 1]! ^= 1;
    expect(() => box.decrypt(sealed)).toThrow();
  });

  it("does not start with a key file that is missing or wrong, or say what is in it", () => {
    expect(() => readKey(join(dir, "none"), false)).toThrow(/could not be read/);
    writeFileSync(join(dir, "short"), "c2hvcnQ=\n");
    expect(() => readKey(join(dir, "short"), false)).toThrow(/32 random bytes/);
    expect(() => readKey(join(dir, "short"), false)).not.toThrow(/c2hvcnQ/);
  });
});

describe("the key and the records it belongs to", () => {
  const open = (over: { keyFile?: string; newKey?: boolean } = {}) => openKey({ data: dir, keyFile: null, newKey: false, ...over }, () => 0);

  it("refuses another key, and says nothing of either", () => {
    open();
    const mine = readFileSync(join(dir, "secret.key"), "utf8");
    const other = Buffer.alloc(32, 9).toString("base64");
    writeFileSync(join(dir, "secret.key"), other);
    expect(() => open()).toThrow(/not the one/);
    expect(() => open()).not.toThrow(other);
    expect(() => open({ keyFile: join(dir, "secret.key") })).toThrow(/not the one/);
    writeFileSync(join(dir, "secret.key"), mine);
    open();
  });

  it("starts with another key when it is told to, and then needs a new copy of it", () => {
    const first = open().copy();
    expect(first.ok && open().confirm(first.value.key).ok && open().copied()).toBe(true);
    rmSync(join(dir, "secret.key"));
    expect(() => open()).toThrow(/is missing/);
    expect(open({ newKey: true }).copied()).toBe(false);
    expect(open().copy()).not.toEqual(first);
  });

  it("goes on with the key of a server from before this check, and with a damaged check", () => {
    writeFileSync(join(dir, "secret.key"), Buffer.alloc(32, 9).toString("base64"));
    writeFileSync(join(dir, "meta.db"), "");
    open();
    writeFileSync(join(dir, "key-check.json"), "{");
    expect(open().copied()).toBe(false);
    rmSync(join(dir, "key-check.json"));
    rmSync(join(dir, "secret.key"));
    expect(() => open()).toThrow(/is missing/);
  });

  it("does not hand out a key that is kept apart", () => {
    const keyFile = join(dir, "elsewhere");
    writeFileSync(keyFile, Buffer.alloc(32, 9).toString("base64"));
    const key = open({ keyFile });
    expect([key.copy().ok, key.confirm(Buffer.alloc(32, 9).toString("base64")).ok]).toEqual([false, false]);
  });
});

describe("the activity log", () => {
  it("goes on where it stopped, newest first, past a line that is cut off", () => {
    const path = join(dir, "activity.log");
    const lines: string[] = [];
    const open = () => createActivityLog(path, (line) => lines.push(line), () => new Date("2026-01-15T10:00:00Z"));
    open().add({ who: "ada@example.com", action: "apply", about: "docs.example.com", ok: true });
    writeFileSync(path, `${readFileSync(path, "utf8")}{"at":"2026`);
    const again = open();
    again.add({ who: "bo@example.com", action: "destroy", about: "docs.example.com", ok: false });
    expect(again.latest().map((e) => e.action)).toEqual(["destroy", "apply"]);
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!.replace("activity ", ""))).toMatchObject({ who: "ada@example.com", ok: true });
    // The new line did not end up behind the broken one.
    expect(open().latest().map((e) => e.action)).toEqual(["destroy", "apply"]);
  });
});

describe("chosen key files", () => {
  it("are kept for an hour, or until used", async () => {
    let now = 0;
    const { add, picker } = createUploads(() => now);
    const { ref } = add("key.json", "{}");
    expect(await picker.read(ref)).toBe("{}");
    now = 61 * 60_000;
    await expect(picker.read(ref)).rejects.toThrow(/no longer selected/);
    const large = add("movie.mov", "x".repeat(70_000));
    await expect(picker.read(large.ref)).rejects.toThrow(/too large/);
    picker.release(large.ref);
    await expect(picker.read(large.ref)).rejects.toThrow(/no longer selected/);
  });
});

describe("the codes of an authenticator", () => {
  // "12345678901234567890", the secret of RFC 6238's own examples, whose last six digits these are.
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  it.each([[59, "287082"], [1111111109, "081804"], [1234567890, "005924"], [2000000000, "279037"], [20000000000, "353130"]])("are those of the standard after %i seconds", (seconds, code) => {
    expect(codeAt(secret, stepAt(seconds * 1000))).toBe(code);
  });

  it("work a step early or late, and never twice", () => {
    const now = 1_234_567_890_000;
    const step = stepAt(now);
    for (const near of [-1, 0, 1]) expect(stepOf(secret, codeAt(secret, step + near), now, 0)).toBe(step + near);
    for (const far of [-2, 2]) expect(stepOf(secret, codeAt(secret, step + far), now, 0)).toBeNull();
    expect(stepOf(secret, codeAt(secret, step), now, step)).toBeNull();
    expect(stepOf(secret, "", now, 0)).toBeNull();
  });

  it("come with secrets and recovery codes of their own", () => {
    expect(mintSecret()).toMatch(/^[A-Z2-7]{32}$/);
    const codes = mintRecoveryCodes();
    expect(new Set(codes).size).toBe(10);
    expect(codes.every((code) => /^(\w{4}-){3}\w{4}$/.test(code) && plainCode(` ${code.toLowerCase()} `).length === 16)).toBe(true);
    expect(enrolmentUri("ABC", "GordoLabs Deployer", "ada@example.com")).toBe("otpauth://totp/GordoLabs%20Deployer%3Aada%40example.com?secret=ABC&issuer=GordoLabs%20Deployer");
  });
});

describe("the wording of the server edition", () => {
  it("leaves the app's own as it is", () => {
    const text = "Remember on this computer";
    expect(wordingFor("app")(text)).toBe(text);
    expect(wordingFor("server")(text)).toBe("Remember on the Deployer's server");
  });
});
