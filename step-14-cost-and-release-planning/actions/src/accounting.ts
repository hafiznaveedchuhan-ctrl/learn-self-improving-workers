// The client of the company's accounting system, which is a mock for now. Only the dispatcher may use this file.
export type Send = (key: string, orgId: string, payload: unknown) => Promise<string>;

/** Sends one action with its key. The accounting system answers a key that it knows with the first confirmation. */
export const accountingApi = (url: string, token: string): Send => async (key, orgId, payload) => {
  const response = await fetch(`${url}/entries`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": key, "stockroom-company": orgId },
    body: JSON.stringify(payload),
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });
  const reply = (await response.json().catch(() => undefined)) as { confirmation?: unknown } | undefined;
  if (!response.ok || typeof reply?.confirmation !== "string") throw new Error(`HTTP ${response.status}`);
  return reply.confirmation;
};
