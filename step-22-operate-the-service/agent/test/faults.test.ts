import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Final, readAgain } from "../src/again.ts";
import { RunBudget } from "../src/limits.ts";
import { ModelCallError } from "../src/model.ts";
import { callWithRetries } from "../src/retry.ts";
import { CredentialEnded } from "../src/vault.ts";
import { api, applyFiles, eventsIn, last, sessionFor, submit, triageOf, vaultFor, world } from "./fake-world.ts";

const [KARACHI, LAHORE] = ["org_karachi_foods", "org_lahore_traders"] as const;
const vaults: Record<string, string> = {};
beforeAll(async () => {
  await applyFiles();
  for (const org of [KARACHI, LAHORE]) vaults[org] = await vaultFor(org);
});
afterEach(() => vi.unstubAllGlobals());

const sort = (org: string) => api("POST", "matches", { org_id: org, vault_id: vaults[org] });
async function triage(org: string) {
  const response = await api("POST", "sessions", await sessionFor(org));
  return last(await eventsIn(response), "session.ended")!;
}
/** How often the last `strikes` did strike. A fault that never struck proves nothing. */
let struck = 0;
/** Strikes the first `times` times that this fault is asked for at this company. */
const strikes = (fault: string, org: string, times: number) => {
  struck = 0;
  return (asked: { fault: string; org_id: string }) => asked.fault === fault && asked.org_id === org && struck < times && ++struck > 0;
};

describe("faults on purpose", () => {
  it.each(["api_overload", "rate_limited"])("%s: the model call is tried again, and the triage is the same", async (fault) => {
    const { state, seen } = world([submit(triageOf(KARACHI))]);
    state.strikes = strikes(fault, KARACHI, 1);
    expect(await triage(KARACHI)).toMatchObject({ accepted: true, turns: 1, result: triageOf(KARACHI) });
    expect(seen.filter((r) => r.host === "api.groq.com")).toHaveLength(1);
    expect(struck).toBe(1);
  });

  it("connector_timeout: a read is repeated, and after the last try the caller hears a 502", async () => {
    const { state } = world([]);
    state.strikes = strikes("connector_timeout", KARACHI, 1);
    expect((await sort(KARACHI)).status).toBe(200);
    expect(struck).toBe(1);
    state.strikes = strikes("connector_timeout", KARACHI, 1000);
    const [karachi, lahore] = await Promise.all([sort(KARACHI), sort(LAHORE)]);
    // Tenant isolation: the fault stays at its company.
    expect([karachi.status, lahore.status]).toEqual([502, 200]);
    expect(struck).toBe(3);
  });

  it("a session whose connector stays silent ends as the service's failure, so that a new run is worth it", async () => {
    const { state } = world([]);
    state.strikes = strikes("connector_timeout", KARACHI, 1000);
    expect(await triage(KARACHI)).toMatchObject({ accepted: false, stop: { reason: "service_failed" } });
  });
});

describe("repeating a model call", () => {
  const budget = () => new RunBudget({ turns: 5, dollars: 1, seconds: 600 });
  const refused = (retryable: boolean, retryAfter?: string) => async () => Promise.reject(new ModelCallError("no", { retryable, status: 529, requestId: null, ...(retryAfter && { retryAfter }) }));

  it("gives up after five tries with longer waits, and says that the service failed", async () => {
    const waits: number[] = [];
    const said = await callWithRetries(refused(true), budget(), async (ms) => void waits.push(ms));
    expect(said).toMatchObject({ ok: false, stop: { reason: "service_failed", detail: expect.stringContaining("after 5 attempts") } });
    expect(waits).toHaveLength(4);
    for (const [n, ms] of waits.entries()) expect(ms).toBeGreaterThanOrEqual(1000 * 2 ** n);
  });

  it("keeps to the wait that the service names, but not to one longer than 90 seconds", async () => {
    const waits: number[] = [];
    const sleep = async (ms: number) => void waits.push(ms);
    await callWithRetries(refused(true, "7"), budget(), sleep);
    expect(waits).toEqual([7000, 7000, 7000, 7000]);
    waits.length = 0;
    expect(await callWithRetries(refused(true, "91"), budget(), sleep)).toMatchObject({ stop: { reason: "service_failed" } });
    expect(waits).toEqual([]);
  });

  it("a request that is wrong itself is no fault of the service, and is not repeated", async () => {
    const call = vi.fn(refused(false));
    expect(await callWithRetries(call, budget())).toMatchObject({ ok: false, stop: { reason: "failed" } });
    expect(call).toHaveBeenCalledTimes(1);
  });
});

describe("repeating a read", () => {
  it("stops after three tries, with longer waits", async () => {
    const waits: number[] = [];
    const read = vi.fn(async () => Promise.reject(new Error("no answer")));
    await expect(readAgain(read, async (ms) => void waits.push(ms))).rejects.toThrow("no answer");
    expect(read).toHaveBeenCalledTimes(3);
    expect(waits).toEqual([1000, 2000]);
  });

  it.each([new Final("refused"), new CredentialEnded("sign in again")])("never repeats what a second try can't change: %s", async (error) => {
    const read = vi.fn(async () => Promise.reject(error));
    await expect(readAgain(read, async () => {})).rejects.toBe(error);
    expect(read).toHaveBeenCalledTimes(1);
  });
});
