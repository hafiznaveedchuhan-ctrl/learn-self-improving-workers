import { CONNECTOR_CALL } from "../../shared/src/on-fault.ts";
import { realSleep, type Sleep } from "./retry.ts";

/** A refusal that a second try can't change: the sandbox's own, or a sign-in that has ended. */
export class Final extends Error {}
/** The other side failed in every try. The message is the last one's. */
export class ServiceFailed extends Error {}

/** Repeats a call that only reads. Each wait is twice as long as the last. */
export async function readAgain<T>(read: () => Promise<T>, sleep: Sleep = realSleep): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (error instanceof Final) throw error;
      if (attempt >= CONNECTOR_CALL.attempts) throw new ServiceFailed(error instanceof Error ? error.message : String(error), { cause: error });
      await sleep(CONNECTOR_CALL.firstWaitSeconds * 1000 * 2 ** (attempt - 1));
    }
  }
}
