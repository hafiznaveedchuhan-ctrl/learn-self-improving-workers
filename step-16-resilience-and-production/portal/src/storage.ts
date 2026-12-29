import { env } from "cloudflare:workers";
import type { Actor } from "./db.ts";

// The originals, in R2. The key starts with the company that the server found out, so no request can name another one's file.

const keyOf = ({ orgId }: Actor, sha256: string) => `org:${orgId}:files/${sha256}`;

export const hashOf = async (bytes: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>)).toHex();
/** The same file again is the same object. R2 refuses bytes that do not have this hash. */
export const keepOriginal = async (actor: Actor, sha256: string, bytes: Uint8Array): Promise<void> => void (await env.FILES.put(keyOf(actor, sha256), bytes, { sha256 }));
export async function originalOf(actor: Actor, sha256: string): Promise<Uint8Array | undefined> {
  const found = await env.FILES.get(keyOf(actor, sha256));
  return found ? new Uint8Array(await found.arrayBuffer()) : undefined;
}
