// The worker's memory as it goes from one part to the other: one owner's files at one published version, with their hash.
// portal/ keeps and publishes it, and agent/ mounts it for one session. Both ask this file what a memory may look like.
import { z } from "zod";

/** The owner of the layer that every company reads. No company can have this id: theirs begin with "org_". */
export const SHARED = "stockroom";
/** Every run loads these two. A page is read only when the worker asks for it. */
export const INSTRUCTIONS = "instructions.md";
export const INDEX = "index.md";
export const LIMITS = { instructionLines: 40, indexLines: 100, pageBytes: 20_000, totalBytes: 200_000 };

/** No dots and no other folders, so a path can't lead out of its own store. */
export const PATH = /^(?:instructions\.md|index\.md|notes\/[a-z0-9][a-z0-9-]{0,79}\.md)$/;
export const MemoryFile = z.strictObject({ path: z.string().regex(PATH), text: z.string() });
export type MemoryFile = z.infer<typeof MemoryFile>;
/** The hash of each file by its path. */
export const Manifest = z.record(z.string(), z.string());
export type Manifest = z.infer<typeof Manifest>;

/** What names one version. A run's log holds these three, and never the text. */
export const MemoryVersion = z.strictObject({ owner: z.string().min(1).max(100), version: z.int().positive(), hash: z.string().regex(/^[0-9a-f]{64}$/) });
export type MemoryVersion = z.infer<typeof MemoryVersion>;
export const Snapshot = MemoryVersion.extend({ files: z.array(MemoryFile).max(200) });
export type Snapshot = z.infer<typeof Snapshot>;

export async function sha256(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
const inOrder = <T>(entries: [string, T][]) => entries.sort(([a], [b]) => (a < b ? -1 : 1));
export const manifestOf = async (files: readonly MemoryFile[]): Promise<Manifest> => Object.fromEntries(inOrder(await Promise.all(files.map(async (f): Promise<[string, string]> => [f.path, await sha256(f.text)]))));
/** One hash for a whole version. The order of the files does not matter. */
export const hashOfManifest = (manifest: Manifest) => sha256(inOrder(Object.entries(manifest)).map(([path, hash]) => `${path} ${hash}\n`).join(""));

export async function snapshotOf(owner: string, version: number, files: MemoryFile[]): Promise<Snapshot> {
  return { owner, version, hash: await hashOfManifest(await manifestOf(files)), files };
}
export const isWhole = async ({ files, hash }: Snapshot) => new Set(files.map((f) => f.path)).size === files.length && (await hashOfManifest(await manifestOf(files))) === hash;

const linesOf = (text: string) => text.trimEnd().split("\n").length;
const bytesOf = (text: string) => new TextEncoder().encode(text).length;
/** One line for each page: - [The title](notes/page.md): when to read it */
const LINK = /\]\((notes\/[^)\s]*)\)/g;
export const pagesIn = (index: string) => [...index.matchAll(LINK)].map((m) => m[1]!);
/** What could end the block that the text stands in, and what a reviewer can't see. */
const HIDDEN = /<\/?\s*memory|[\p{Cf}\p{Co}]|[\p{Cc}--[\n\t]]/iv;

/** Why these files can't be published. An empty list means that their form is right. It says nothing about whether they are true. */
export function memoryProblems(files: readonly MemoryFile[]): string[] {
  const parsed = z.array(MemoryFile).max(200).safeParse(files);
  if (!parsed.success) return [`the files do not have their form: ${z.prettifyError(parsed.error)}`];
  const problems: string[] = [];
  const text = new Map(files.map((f) => [f.path, f.text]));
  if (text.size !== files.length) problems.push("one path stands there twice");
  for (const path of [INSTRUCTIONS, INDEX]) if (!text.get(path)?.trim()) problems.push(`${path} is missing or empty`);
  const instructions = linesOf(text.get(INSTRUCTIONS) ?? "");
  if (instructions >= LIMITS.instructionLines) problems.push(`${INSTRUCTIONS} has ${instructions} lines. Keep it under ${LIMITS.instructionLines}: every run loads all of them`);
  if (linesOf(text.get(INDEX) ?? "") > LIMITS.indexLines) problems.push(`${INDEX} has more than ${LIMITS.indexLines} lines`);
  for (const [path, content] of text) {
    if (bytesOf(content) > LIMITS.pageBytes) problems.push(`${path} is longer than ${LIMITS.pageBytes} bytes`);
    if (HIDDEN.test(content)) problems.push(`${path} has characters that nobody can see, or a memory tag`);
  }
  if (files.reduce((sum, f) => sum + bytesOf(f.text), 0) > LIMITS.totalBytes) problems.push(`all files together are longer than ${LIMITS.totalBytes} bytes`);
  // A page that the index does not name is never read, and a name without a page sends the worker nowhere.
  const [pages, named] = [[...text.keys()].filter((p) => p.startsWith("notes/")), pagesIn(text.get(INDEX) ?? "")];
  for (const page of pages) if (named.filter((n) => n === page).length !== 1) problems.push(`${INDEX} must name ${page} exactly once`);
  for (const name of new Set(named)) if (!text.has(name)) problems.push(`${INDEX} names ${name}, which is not there`);
  return problems;
}
