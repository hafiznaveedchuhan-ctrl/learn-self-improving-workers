import { z } from "zod";
import { MOST_DAYS, WAITS_FOR } from "../../shared/src/follow-ups.ts";
import type { Emit, SessionEvent } from "./events.ts";
import { FOLLOW_UP } from "./exceptions.ts";
import type { Turn } from "./loop.ts";
import { defineTool, type WorkerTool } from "./tools.ts";

const Input = z.strictObject({
  document: z.string().min(1).max(40).describe("A document of this session."),
  in_days: z.int().min(1).max(MOST_DAYS).describe("In how many days to look again."),
  waits_for: z.enum(WAITS_FOR).describe("What should have happened by then."),
});

export interface FollowUpOptions {
  documents: readonly string[];
  emit: Emit;
  /** At most this many in one session. */
  most: number;
  /** The turns so far, so that a new part of the session does not start counting again. */
  before?: Turn[];
}
/**
 * The worker's only way to come back to a document by itself. It starts nothing: the event goes to the portal, which sets a
 * timer, and the timer puts an event into the company's inbox when it is due.
 */
export function followUpTool({ documents, emit, most, before = [] }: FollowUpOptions): WorkerTool {
  const set = new Set(before.flatMap((t) => t.tools).filter((t) => t.name === FOLLOW_UP && !t.failed).map((t) => (t.input as { document: string }).document));
  return defineTool(
    FOLLOW_UP,
    `Look at one document again in some days, when time alone can settle it, such as a delivery that is still on its way. It changes no verdict and no action: you still hand over a verdict now, and the clerk still reads it. One for each document, at most ${most} in a session.`,
    Input,
    ({ document, in_days, waits_for }, callId) => {
      if (!documents.includes(document)) throw new Error(`${document} is not a document of this session.`);
      if (set.has(document)) throw new Error(`${document} has a follow-up already.`);
      if (set.size >= most) throw new Error(`This session has set ${most} follow-ups already. Go on without another one.`);
      set.add(document);
      emit({ type: "follow_up.set", id: callId, document, in_days, waits_for } satisfies SessionEvent);
      return { set: true, note: "Now hand over your verdict on the document as it is today." };
    },
  );
}
