/** One company's trouble never stops the next one's work. The clock comes back in a minute. */
export async function alone(what: string, orgId: string, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (error) {
    console.error(JSON.stringify({ clock: what, tenant: orgId, error: error instanceof Error ? error.name : "unknown" }));
  }
}
