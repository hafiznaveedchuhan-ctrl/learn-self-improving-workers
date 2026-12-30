/** Is this caller the program that has this key? Hashes have one length, so the comparison tells nothing about the key. */
export async function hasKey(request: Request, key: string | undefined): Promise<boolean> {
  const digest = (value: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return key !== undefined && key.length >= 32 && crypto.subtle.timingSafeEqual(await digest(request.headers.get("authorization") ?? ""), await digest(`Bearer ${key}`));
}
export const machineProblem = (status: number, error: string) => Response.json({ error }, { status, headers: { "cache-control": "no-store" } });
/** The JSON of a request, or the answer to one that is too long or no JSON. */
export async function jsonOf(request: Request, most: number): Promise<{ body: unknown } | { refused: Response }> {
  const text = await request.text();
  if (text.length > most) return { refused: machineProblem(413, "This is too long.") };
  try {
    return { body: JSON.parse(text) };
  } catch {
    return { refused: machineProblem(400, "Send JSON.") };
  }
}
