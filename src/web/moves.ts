// The server's side of a move: makes codes, takes in what the app sends, and hands it to the manager once an owner has
// accepted it. Until then it lies here encrypted and does nothing.
import type { KeyObject } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { isLoopbackHostname } from "../auth/request-gates";
import { writeAtomic } from "../engine/files";
import type { Manager } from "../main/manager";
import { readParcel, type Parcel } from "../move/parcel";
import { createMoveKey, isProof, MOVE_ID, proofOf, talkKey, unseal, writeCode, type Ask, type MoveAnswer, type MoveCode } from "../move/seal";
import { productOf } from "../products";
import type { Result } from "../shared/contract";
import { DeployError, type SecretBox } from "../shared/internal";
import type { Arrival } from "../shared/server-contract";

export const CODE_MS = 15 * 60_000;
/** Codes that wait at the same time. */
const CODES = 20;

/** What stays of a move, for as long as the server does: the app may ask weeks later. */
interface Note {
  talk: string;
  state: "waiting" | "accepted" | "refused" | "canceled";
  error?: { title: string; hint: string };
  arrival?: Omit<Arrival, "id">;
}

export interface Moves {
  /** Anything at all is known about it. Asked before a request's body is read. */
  knows(id: string): boolean;
  /** Answers the app. Without a proof when the request had none either. */
  ask(id: string, ask: Ask, body: Record<string, unknown>): Promise<{ answer: string; proof?: string }>;
  arrivals(): Arrival[];
  makeCode(): Result<{ code: string; until: string }>;
  accept(id: string): Promise<Result<{ deployment: string }>>;
  refuse(id: string): Promise<Result<null>>;
  /** What the activity log calls it. */
  nameOf(id: string): string | null;
}

export interface MovesOptions {
  /** A folder of its own. */
  dir: string;
  box: SecretBox;
  manager: Pick<Manager, "receive" | "received" | "checkArrival">;
  publicOrigin(): string;
  now(): number;
  /** Something came in, or was called off by the app. */
  onEvent(action: "receiveMove" | "cancelMove", about: string | null, ok: boolean): void;
}

const problemOf = (error: unknown): { title: string; hint: string } => (error instanceof DeployError ? { title: error.user.title, hint: error.user.hint }
  : { title: "The deployment could not be taken over.", hint: "Check that the server's disk is not full, then try again." });

export function createMoves({ dir, box, manager, publicOrigin, now, onEvent }: MovesOptions): Moves {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const notePath = (id: string): string => join(dir, `${id}.note`);
  const parcelPath = (id: string): string => join(dir, `${id}.parcel`);
  /** Only in memory: a restart ends them, and what was sent to one can never be opened again. */
  const codes = new Map<string, { code: MoveCode; privateKey: KeyObject; talk: string; until: number }>();
  const notes = new Map<string, Note>();
  for (const name of readdirSync(dir)) {
    const id = name.slice(0, -".note".length);
    if (!name.endsWith(".note") || !MOVE_ID.test(id)) continue;
    // With another key than it was written with, it is of no use to anyone.
    try { notes.set(id, JSON.parse(box.decrypt(readFileSync(join(dir, name)))) as Note); } catch { /* As if it had never been. */ }
  }

  function keep(id: string, note: Note): void {
    writeAtomic(notePath(id), box.encrypt(JSON.stringify(note)));
    notes.set(id, note);
    if (note.state !== "waiting") rmSync(parcelPath(id), { force: true });
  }

  /** One after another: an owner may accept in the moment the app takes it back. */
  let last: Promise<unknown> = Promise.resolve();
  function inTurn<T>(work: () => Promise<T>): Promise<T> {
    const mine = last.then(work);
    last = mine.catch(() => undefined);
    return mine;
  }

  const parcelOf = (id: string): Parcel => readParcel(box.decrypt(readFileSync(parcelPath(id))));

  async function takeOver(id: string, note: Note): Promise<string> {
    const parcel = parcelOf(id);
    await manager.receive(parcel, id);
    const { arrival: _arrival, ...rest } = note;
    keep(id, { ...rest, state: "accepted" });
    return parcel.record.id;
  }

  // A stop between the two steps of takeOver(): the deployment is here, so nobody may be told anything else.
  void inTurn(async () => {
    for (const [id, note] of notes) if (note.state === "waiting" && await manager.received(id)) await takeOver(id, note).catch(() => undefined);
  });

  function waiting(id: string): Note | null {
    const note = notes.get(id);
    return note?.state === "waiting" && existsSync(parcelPath(id)) ? note : null;
  }

  const opened = (id: string) => {
    const open = codes.get(id);
    if (open && open.until <= now()) codes.delete(id);
    return codes.get(id) ?? null;
  };

  async function send(id: string, sealed: unknown): Promise<void> {
    const open = opened(id);
    // Sent twice, because the first answer was lost: what is known about it stands.
    if (!open) return;
    codes.delete(id);
    const { talk } = open;
    let about: string | null = null;
    try {
      const parcel = readParcel(((): string => {
        try {
          return unseal(open.code, open.privateKey, Buffer.from(typeof sealed === "string" ? sealed : "", "base64"));
        } catch {
          throw new DeployError({ title: "The deployment did not arrive in one piece.", hint: "Get a new code, then try again." });
        }
      })());
      const { record } = parcel;
      about = record.settings.domain;
      if (new URL(publicOrigin()).hostname === record.settings.domain) {
        throw new DeployError({ title: "This is the web Deployer itself.", hint: "Its own server stays with the app that set it up." });
      }
      await manager.checkArrival(parcel);
      writeAtomic(parcelPath(id), box.encrypt(JSON.stringify(parcel)));
      keep(id, {
        talk, state: "waiting",
        arrival: { domain: about, product: productOf(record).name, target: record.target, address: record.outputs?.publicIp ?? "", at: new Date(now()).toISOString() },
      });
    } catch (error) {
      keep(id, { talk, state: "refused", error: problemOf(error) });
    }
    onEvent("receiveMove", about, notes.get(id)!.state === "waiting");
  }

  async function cancel(id: string): Promise<void> {
    const open = opened(id);
    const note = waiting(id);
    // Somebody accepted it, and the last step of that is still to come.
    if (note && await manager.received(id)) return void await takeOver(id, note);
    if (!open && notes.get(id)?.state !== "waiting") return;
    codes.delete(id);
    keep(id, { talk: open?.talk ?? notes.get(id)!.talk, state: "canceled" });
    if (note) onEvent("cancelMove", note.arrival?.domain ?? null, true);
  }

  const missing: Result<never> = { ok: false, error: { title: "This deployment is not waiting any more.", hint: "It was accepted, refused, or taken back in the app." } };

  return {
    knows: (id) => notes.has(id) || opened(id) !== null,

    async ask(id, ask, { nonce, proof, sealed }) {
      const talk = notes.get(id)?.talk ?? opened(id)?.talk;
      if (!talk || typeof nonce !== "string" || nonce.length > 100 || !isProof(proof, talk, "ask", ask, nonce)) return { answer: JSON.stringify({ state: "unknown" } satisfies MoveAnswer) };
      return inTurn(async () => {
        if (ask === "send") await send(id, sealed);
        if (ask === "cancel") await cancel(id);
        const note = notes.get(id);
        const answer = JSON.stringify({ state: note?.state ?? (opened(id) ? "open" : "unknown"), ...(note?.error ? { error: note.error } : {}) } satisfies MoveAnswer);
        return { answer, proof: proofOf(talk, "answer", ask, nonce, answer) };
      });
    },

    arrivals: () => [...notes].flatMap(([id, { arrival }]) => (waiting(id) && arrival ? [{ id, ...arrival }] : [])).sort((a, b) => a.at.localeCompare(b.at)),

    makeCode() {
      const origin = publicOrigin();
      const { protocol, hostname } = new URL(origin);
      if (protocol !== "https:" && !isLoopbackHostname(hostname)) {
        return { ok: false, error: { title: "This Deployer does not use a secure connection.", hint: "Deployments can only be moved to an address that starts with https." } };
      }
      for (const id of [...codes.keys()]) opened(id);
      // The oldest one goes.
      if (codes.size >= CODES) codes.delete(codes.keys().next().value!);
      const { code, privateKey } = createMoveKey(origin);
      const until = now() + CODE_MS;
      codes.set(code.id, { code, privateKey, talk: talkKey(code), until });
      return { ok: true, value: { code: writeCode(code), until: new Date(until).toISOString() } };
    },

    accept: (id) => inTurn(async () => {
      const note = waiting(id);
      if (!note) return missing;
      try {
        return { ok: true, value: { deployment: await takeOver(id, note) } };
      } catch (error) {
        return { ok: false, error: problemOf(error) };
      }
    }),

    refuse: (id) => inTurn(async () => {
      const note = waiting(id);
      if (!note || await manager.received(id)) return missing;
      keep(id, { talk: note.talk, state: "refused" });
      return { ok: true, value: null };
    }),

    nameOf: (id) => notes.get(id)?.arrival?.domain ?? null,
  };
}
