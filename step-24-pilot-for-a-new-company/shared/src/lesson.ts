// One candidate on its way to a lesson: how its change looks in the files of a memory. portal/ publishes exactly the files
// that evals/ has tried, because both make them here, and their hash is compared.
import { INDEX, type MemoryFile } from "./memory.ts";

export interface Change {
  action: "add" | "change" | "remove";
  page: string;
  text: string;
}
export interface Lesson {
  title: string;
  change: Change;
}

const NO_PAGE = "There is no page yet.";
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
/** The page's first sentence. A run loads the index and not the page, so this line must say when the page helps. */
function gistOf(text: string): string {
  const flat = oneLine(text);
  const sentence = /^.*?[.!?](?=\s|$)/.exec(flat)?.[0] ?? flat;
  return sentence.length > 200 ? `${sentence.slice(0, 197)}...` : sentence;
}
// No bracket of a title or a sentence may end the link or begin another one.
const plain = (text: string) => oneLine(text).replace(/[[\]()]/g, "");
const lineFor = (page: string, title: string, text: string) => `- [${plain(title)}](${page}): ${plain(gistOf(text))}`;

/** The files with this one change, or why it does not fit them. Nothing else in them changes. */
export function applied(files: readonly MemoryFile[], { title, change: { action, page, text } }: Lesson): { files: MemoryFile[] } | { problem: string } {
  const old = files.find((f) => f.path === page);
  const index = files.find((f) => f.path === INDEX);
  if (!index) return { problem: "this memory has no index" };
  if (!page.startsWith("notes/")) return { problem: `a lesson never changes ${page}` };
  if (action !== "add" && !old) return { problem: `there is no page ${page} to ${action}` };
  const rest = files.filter((f) => f !== old && f !== index);
  const others = index.text.trimEnd().split("\n").filter((line) => !line.includes(`](${page})`) && line !== NO_PAGE);
  if (action === "remove") return { files: [...rest, { path: INDEX, text: `${others.join("\n")}\n` }] };
  // An addition to a page that is there keeps what it says, and its place in the index.
  const whole = action === "add" && old ? `${old.text.trimEnd()}\n\n${text.trim()}\n` : `# ${oneLine(title)}\n\n${text.trim()}\n`;
  const line = action === "add" && old ? index.text.split("\n").find((l) => l.includes(`](${page})`))! : lineFor(page, title, text);
  return { files: [...rest, { path: page, text: whole }, { path: INDEX, text: `${[...others, line].join("\n")}\n` }] };
}
