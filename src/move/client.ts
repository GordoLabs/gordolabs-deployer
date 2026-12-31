// The app's side of a move: the few things it asks a Deployer server.
import { randomBytes } from "node:crypto";
import { DeployError } from "../shared/internal";
import { isProof, MOVE_STATES, proofOf, type Ask, type MoveAnswer } from "./seal";

const TIMEOUT_MS = 60_000;
const LONGEST = 64 * 1024;

export interface MoveTo { to: string; id: string; talk: string }
/** Throws DeployError when no answer came that is surely the server's. Then nobody knows whether it did what was asked. */
export type AskServer = (move: MoveTo, ask: Ask, sealed?: Buffer) => Promise<MoveAnswer>;

const noAnswer = (to: string, why?: string): DeployError => new DeployError({
  title: "The web Deployer did not answer.",
  hint: `Check that ${to} opens on this computer and that your network may reach it, then try again.`,
  ...(why ? { detail: why } : {}),
});

export function createAskServer(fetchFn: typeof fetch): AskServer {
  return async ({ to, id, talk }, ask, sealed) => {
    const nonce = randomBytes(16).toString("base64url");
    let status = 0;
    let body: string;
    try {
      const response = await fetchFn(`${to}/api/move/${id}/${ask}`, {
        method: "POST", headers: { "content-type": "application/json" }, redirect: "error", credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS),
        body: JSON.stringify({ nonce, proof: proofOf(talk, "ask", ask, nonce), ...(sealed ? { sealed: sealed.toString("base64") } : {}) }),
      });
      status = response.status;
      body = await response.text();
    } catch (cause) {
      throw noAnswer(to, cause instanceof Error ? cause.message : undefined);
    }
    let reply: { answer?: unknown; proof?: unknown };
    let answer: MoveAnswer;
    try {
      if (body.length > LONGEST) throw new Error("Too long");
      reply = JSON.parse(body) as typeof reply;
      answer = JSON.parse(reply.answer as string) as MoveAnswer;
      if (!MOVE_STATES.includes(answer.state)) throw new Error("Unknown answer");
    } catch {
      throw status === 403
        ? new DeployError({ title: "The web Deployer does not let this computer in.", hint: "It only opens from certain networks. Connect to one of them, then try again." })
        : noAnswer(to, status ? `HTTP ${status}` : undefined);
    }
    // Without a proof it can only be "unknown": the server does not have the key of a move it does not know.
    if (!isProof(reply.proof, talk, "answer", ask, nonce, reply.answer as string)) {
      if (answer.state === "unknown") return { state: "unknown" };
      throw noAnswer(to, "The answer was not the server's");
    }
    return answer;
  };
}
