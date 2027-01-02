// What the clouds share when they turn machines and databases off and on.
import type { PowerContext } from "../shared/internal";
import { fail } from "./common";

const SECOND = 1000;
const MINUTE = 60 * SECOND;
/** A database can take a quarter of an hour to start, and longer when its last stop has not finished. */
export const LIMIT = 30 * MINUTE;

/**
 * Asks `state` until it is one of `done`. As soon as it is `from`, `act` is called, once. In any other state the provider is busy with
 * something else, which is waited out. Throws after `limitMs`.
 */
export async function reach({ wait }: PowerContext, what: string, { state, done, from, act, limitMs = LIMIT }: {
  state: () => Promise<string>; done: string[]; from: string; act: () => Promise<unknown>; limitMs?: number;
}): Promise<void> {
  let acted = false;
  let last = "";
  for (let waited = 0; waited <= limitMs; waited += 5 * SECOND) {
    last = await state();
    if (done.includes(last)) return;
    if (last === from && !acted) {
      await act();
      acted = true;
    }
    await wait(5 * SECOND);
  }
  throw fail(`${what} did not get there in time.`, "Wait a few minutes, then try again. What is done already stays done.", `Its state is: ${last}`);
}

export const vanished = (vendor: string, what: string) => fail(
  `${what} is no longer in your ${vendor} account.`,
  `Look in the console of ${vendor}. If somebody deleted it there, this deployment can't be turned off or on any more, but you can still delete it here.`,
);

/** The product's server first and its database after it, so that nothing loses its database while it writes. Terraform's addresses. */
export const addressesOf = (type: string): [server: string, dataServer: string] => [`${type}.this`, `${type}.data_server[0]`];
