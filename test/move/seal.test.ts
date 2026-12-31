import { describe, expect, it } from "vitest";
import { createMoveKey, isProof, proofOf, readCode, sealFor, talkKey, unseal, writeCode } from "../../src/move/seal";

const ORIGIN = "https://deploy.example.com";

describe("a move code", () => {
  it("carries everything the app needs, also when it was pasted in pieces", () => {
    const { code } = createMoveKey(ORIGIN);
    const text = writeCode(code);
    expect(readCode(text)).toEqual(code);
    expect(readCode(`  ${text.slice(0, 40)}\n${text.slice(40)} `)).toEqual(code);
  });

  it("is refused when it is something else, or leads where nothing secret may go", () => {
    const { code } = createMoveKey(ORIGIN);
    for (const text of ["", "move1.", "move1.AAAA", "move2.x", writeCode(code).slice(0, -8), "x".repeat(5000)]) expect(readCode(text)).toBeNull();
    for (const origin of ["http://deploy.example.com", "https://deploy.example.com/path", "ftp://deploy.example.com", "nonsense"]) expect(readCode(writeCode({ ...code, origin }))).toBeNull();
    expect(readCode(writeCode({ ...code, origin: "http://127.0.0.1:4000" }))).not.toBeNull();
    expect(readCode(writeCode({ ...code, id: "../../etc/passwd" }))).toBeNull();
  });
});

describe("a sealed parcel", () => {
  it("opens only for the server that made the code, and only unchanged", () => {
    const mine = createMoveKey(ORIGIN);
    const sealed = sealFor(mine.code, "the state");
    expect(unseal(mine.code, mine.privateKey, sealed)).toBe("the state");
    expect(sealed.includes("the state")).toBe(false);
    for (const at of [0, 40, 50, sealed.length - 1]) {
      const changed = Buffer.from(sealed);
      changed[at]! ^= 1;
      expect(() => unseal(mine.code, mine.privateKey, changed)).toThrow();
    }
    const other = createMoveKey(ORIGIN);
    expect(() => unseal(mine.code, other.privateKey, sealed)).toThrow();
    // Knowing the public key and the id is not enough to send something.
    expect(() => unseal(mine.code, mine.privateKey, sealFor({ ...mine.code, secret: other.code.secret }, "forged"))).toThrow();
    expect(() => unseal(mine.code, mine.privateKey, Buffer.alloc(10))).toThrow();
  });
});

it("a proof is for one question, one answer and one move", () => {
  const talk = talkKey(createMoveKey(ORIGIN).code);
  const proof = proofOf(talk, "answer", "look", "n1", "yes");
  expect(isProof(proof, talk, "answer", "look", "n1", "yes")).toBe(true);
  for (const parts of [["answer", "look", "n2", "yes"], ["answer", "look", "n1", "no"], ["ask", "look", "n1", "yes"], ["answer", "look", "n1y", "es"]]) expect(isProof(proof, talk, ...parts)).toBe(false);
  expect(isProof(proof, talkKey(createMoveKey(ORIGIN).code), "answer", "look", "n1", "yes")).toBe(false);
  expect(isProof(undefined, talk, "answer")).toBe(false);
});
