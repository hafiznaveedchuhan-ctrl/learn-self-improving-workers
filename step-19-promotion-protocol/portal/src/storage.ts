import { env } from "cloudflare:workers";
import type { Actor } from "./db.ts";

// The originals and the memory files, in R2. The key starts with the company that the server found out, so no request can name another one's file.

const keyOf = ({ orgId }: Actor, sha256: string) => `org:${orgId}:files/${sha256}`;

export const hashOf = async (bytes: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)).toHex();
/** The same file again is the same object. R2 refuses bytes that do not have this hash. */
export const keepOriginal = async (actor: Actor, sha256: string, bytes: Uint8Array): Promise<void> => void (await env.FILES.put(keyOf(actor, sha256), bytes, { sha256 }));
export async function originalOf(actor: Actor, sha256: string): Promise<Uint8Array | undefined> {
  const found = await env.FILES.get(keyOf(actor, sha256));
  return found ? new Uint8Array(await found.arrayBuffer()) : undefined;
}

/** The files of one published version. The number belongs to one version for ever, and memory.ts writes it once. */
const memoryKey = (owner: string, version: number, path: string) => `org:${owner}:memory/published/v${version}/${path}`;
export const keepMemoryFile = async (owner: string, version: number, path: string, text: string, sha256: string): Promise<void> => void (await env.FILES.put(memoryKey(owner, version, path), text, { sha256 }));
export const memoryFileOf = async (owner: string, version: number, path: string): Promise<string | undefined> => (await env.FILES.get(memoryKey(owner, version, path)))?.text();
/** A dream's proposals. They stand beside the published memory, and memoryFor in memory.ts never looks here. */
const candidateKey = (orgId: string, dream: string, id: string) => `org:${orgId}:memory/candidates/${dream}/${id}.json`;
export const keepCandidate = async (orgId: string, dream: string, id: string, text: string, sha256: string): Promise<void> => void (await env.FILES.put(candidateKey(orgId, dream, id), text, { sha256 }));
export const candidateOf = async (orgId: string, dream: string, id: string): Promise<string | undefined> => (await env.FILES.get(candidateKey(orgId, dream, id)))?.text();
/** One run's own notes. No function here reads them. */
export const keepScratch = async ({ orgId }: Actor, run: string, text: string): Promise<void> => void (await env.FILES.put(`org:${orgId}:memory/scratch/${run}/notes.md`, text));
