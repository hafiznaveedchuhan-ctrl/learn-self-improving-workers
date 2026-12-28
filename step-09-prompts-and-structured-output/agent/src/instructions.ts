import { hashOf } from "./resources.ts";

// The rules for a change of the worker's instructions. scripts/apply.ts asks them before anything goes live.

export const MOST_LINES = 40;
/** Windows and git may store the same text with other line ends. */
export const plain = (text: string) => text.replaceAll("\r\n", "\n");
export const instructionsId = async (text: string) => (await hashOf(plain(text))).slice(0, "sha256:".length + 12);

/** Why these instructions may not go live, or undefined when they may. `committed` is undefined when git has no such file. */
export async function whyNotLive(text: string, committed: string | undefined, changelog: string): Promise<string | undefined> {
  const lines = plain(text).trimEnd().split("\n").length;
  if (lines >= MOST_LINES) return `prompts/instructions.md has ${lines} lines. Keep it under ${MOST_LINES}: every run loads all of them.`;
  const id = await instructionsId(text);
  const newest = /^## .*$/m.exec(changelog)?.[0];
  if (!newest?.includes(id)) return `The newest entry of prompts/CHANGELOG.md is not about this text. Add one with ${id}, and say what changed and what eval:compare showed.`;
  if (committed === undefined || plain(committed) !== plain(text)) return "prompts/instructions.md is not the committed file. Commit it first, so that what runs is what was reviewed.";
  return undefined;
}
