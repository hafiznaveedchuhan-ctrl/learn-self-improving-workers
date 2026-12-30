
import type { Snapshot } from "../../shared/src/memory.ts";
import { memoryText } from "./memory.ts";
import { HOW_TO_WORK, hashOf, type AgentConfig } from "./resources.ts";

// The rules for a change of the worker's instructions. scripts/apply.ts asks them before anything goes live.

export const MOST_LINES = 40;
/** Windows and git may store the same text with other line ends. */
export const plain = (text: string) => text.replaceAll("\r\n", "\n");
type Texts = Pick<AgentConfig, "instructions" | "month_end_instructions" | "exceptions_instructions" | "investigator_instructions">;
/** Which steps a run reads. A month-end job, the exceptions of a payment run and an investigation each have their own, and share the match rule. */
export type Steps = { job: string } | "exceptions" | "investigation" | undefined;
/** What the model reads. The memory comes last: the rules stand above it, and the text before it stays the same for the cache. */
export function systemFor(agent: Texts, company: string, steps?: Steps, memory: readonly Snapshot[] = []): string {
  const job = typeof steps === "object" ? steps.job : undefined;
  const own = job !== undefined ? agent.month_end_instructions : steps === "exceptions" ? agent.exceptions_instructions : steps === "investigation" ? agent.investigator_instructions : undefined;
  const text = own === undefined ? agent.instructions : agent.instructions.replace(HOW_TO_WORK, () => own.trim());
  return text.replaceAll("{{company}}", company).replaceAll("{{job}}", job ?? "") + memoryText(memory);
}

/** The reader of files has a text of its own. It shares nothing with the worker, not even the match rule. */
export const readerSystem = ({ reader_instructions }: Pick<AgentConfig, "reader_instructions">, company: string) => reader_instructions.replaceAll("{{company}}", company);

/** The dream has its own text too. */
export const dreamerSystem = ({ dreamer_instructions }: Pick<AgentConfig, "dreamer_instructions">, company: string) => dreamer_instructions.replaceAll("{{company}}", company);

export const instructionsId = async (text: string) => (await hashOf(plain(text))).slice(0, "sha256:".length + 12);

/** Why these instructions may not go live, or undefined when they may. `committed` is undefined when git has no such file. */
export async function whyNotLive(text: string, committed: string | undefined, changelog: string, file = "instructions.md", log = "CHANGELOG.md"): Promise<string | undefined> {
  const lines = plain(text).trimEnd().split("\n").length;
  if (lines >= MOST_LINES) return `prompts/${file} has ${lines} lines. Keep it under ${MOST_LINES}: every run loads all of them.`;
  const id = await instructionsId(text);
  const newest = /^## .*$/m.exec(changelog)?.[0];
  if (!newest?.includes(id)) return `The newest entry of prompts/${log} is not about this text. Add one with ${id}, and say what changed and what eval:compare showed.`;
  if (committed === undefined || plain(committed) !== plain(text)) return `prompts/${file} is not the committed file. Commit it first, so that what runs is what was reviewed.`;
  return undefined;
}
