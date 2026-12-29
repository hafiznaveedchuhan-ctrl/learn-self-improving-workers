// What a dream writes: a proposal, with what was seen kept apart from what it might mean. agent/ makes it and portal/ stores
// it. Nothing here publishes one: step 19's protocol decides.
import { z } from "zod";
import { PATH } from "./memory.ts";
import { KINDS, SCOPES, SOURCES } from "./promotion-rules.ts";

const short = z.string().min(1).max(600);
/** What the model writes. Code adds the rest. */
export const Proposed = {
  kind: z.enum(KINDS),
  scope: z.enum(SCOPES),
  title: z.string().min(1).max(100),
  seen: short.describe("Only what the cited lines show. No reason and no advice."),
  cause: short.describe("Your guess why it happens, and one other explanation that would fit too."),
  change: z.strictObject({
    action: z.enum(["add", "change", "remove"]),
    page: z.string().regex(PATH).nullable().describe("The memory page, such as notes/credits.md. Null for the scope worker."),
    text: z.string().max(1_500).describe("The one small lesson, as the page should say it, or the change to the tool or the prompt. Empty for remove."),
  }),
};
export const EvidenceLine = z.strictObject({ session: z.string().min(1), line: z.int().positive(), document: z.string().nullable(), source: z.enum(SOURCES), quote: z.string().min(1).max(400) });
export type EvidenceLine = z.infer<typeof EvidenceLine>;
/** A proposal after the host's checks. Every quote stands in the line that it names. */
export const Checked = z.strictObject({
  ...Proposed,
  evidence: z.array(EvidenceLine).min(1).max(30),
  support: z.strictObject({
    /** Independent sessions, as docs/promotion-rules.md counts them, and how many this kind needs. */
    sessions: z.int().min(0),
    needed: z.int().positive(),
    enough: z.boolean(),
    /** True when a supplier's words are in it or behind it. */
    outside_text: z.boolean(),
  }),
});
export type Checked = z.infer<typeof Checked>;
/** One file in the candidates store. */
export const Candidate = z.strictObject({ id: z.string(), org_id: z.string(), dream: z.uuid(), memory: z.array(z.strictObject({ owner: z.string(), version: z.int() })), ...Checked.shape });
export type Candidate = z.infer<typeof Candidate>;
