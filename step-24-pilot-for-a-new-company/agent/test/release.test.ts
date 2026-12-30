import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";
import agentYaml from "../agent.yaml?raw";
import environmentYaml from "../environment.yaml?raw";
import policiesYaml from "../policies.yaml?raw";
import type { Lock } from "../src/apply.ts";
import { releaseToAll, rollBack, startCanary, type ReleaseApi } from "../src/release.ts";
import { parseConfig, type ConfigSet } from "../src/resources.ts";
import { api, eventsIn, last, sessionFor, submit, texts, triageOf, world } from "./fake-world.ts";

// The host's side of a release: the canary companies first, then all, and one step back at any moment.

const [KARACHI, LAHORE] = ["org_karachi_foods", "org_lahore_traders"] as const;
const files = (): ConfigSet => ({
  agent: parseConfig("agent", { ...parse(agentYaml), ...texts }),
  environment: parseConfig("environment", parse(environmentYaml)),
  policies: parseConfig("policies", parse(policiesYaml)),
});
async function call(method: string, path: string, body?: unknown) {
  const response = await api(method, path, body);
  if (!response.ok) throw new Error(((await response.json()) as { error: string }).error);
  return response.status === 204 ? undefined : ((await response.json()) as any);
}
const host: ReleaseApi = {
  list: () => call("GET", "resources"),
  put: (kind, config, expected_version) => call("PUT", `resources/${kind}`, { config, expected_version }),
  add: (kind, config) => call("POST", `versions/${kind}`, { config }),
  canary: () => call("GET", "canary"),
  startCanary: (org_ids, versions) => call("PUT", "canary", { org_ids, versions }),
  endCanary: () => call("DELETE", "canary"),
  goLive: (versions, expected) => call("PUT", "live", { versions, expected }),
};

/** What a new session of this company runs, from the session's own events. */
async function runs(org: string): Promise<{ policies: number; dollars: number }> {
  world([submit(triageOf(org))]);
  const start = last(await eventsIn(await api("POST", "sessions", await sessionFor(org))), "session.started")!;
  return { policies: start.policies.version, dollars: start.budget.dollars };
}
const withBudget = (dollars: number) => {
  const next = files();
  next.policies.session_budget.dollars = dollars;
  return next;
};

/** Before each test 0.15 is live, and nothing else is on. */
let lock: Lock;
let first: number;
beforeAll(async () => {
  lock = await startCanary(files(), [KARACHI], { host: "https://host.example", resources: {} }, host);
  // The very first release: nothing is live yet, so only the canary company can start a session.
  expect((await runs(KARACHI)).policies).toBe(1);
  expect((await api("POST", "sessions", await sessionFor(LAHORE))).status).toBe(409);
  const done = await releaseToAll(lock, host);
  expect(done.previous).toBeUndefined();
  await expect(rollBack(done.lock, done.previous, host)).rejects.toThrow("no earlier release");
  lock = done.lock;
});
beforeEach(() => void (first = lock.resources.policies!.version));
afterEach(() => vi.unstubAllGlobals());

describe("a release", () => {
  it("reaches the canary company first, then all, and one step back restores the lock file as it was", async () => {
    const before = structuredClone(lock);
    const canary = await startCanary(withBudget(0.05), [KARACHI], lock, host);
    expect(canary.resources).toEqual(before.resources);
    expect(canary.canary).toMatchObject({ org_ids: [KARACHI], resources: { agent: before.resources.agent, policies: { version: first + 1 } } });
    expect(await runs(KARACHI)).toEqual({ policies: first + 1, dollars: 0.05 });
    expect(await runs(LAHORE)).toEqual({ policies: first, dollars: 0.15 });

    const all = await releaseToAll(canary, host);
    expect(all.previous).toEqual(before);
    expect(await runs(LAHORE)).toEqual({ policies: first + 1, dollars: 0.05 });

    const back = await rollBack(all.lock, all.previous, host);
    expect(back).toEqual({ lock: before, previous: undefined, did: "last release restored" });
    for (const org of [KARACHI, LAHORE]) expect(await runs(org), org).toEqual({ policies: first, dollars: 0.15 });
    lock = back.lock;
  });

  it("a rollback with a canary on touches only the canary company, and the same files get the same version again", async () => {
    const canary = await startCanary(withBudget(0.05), [KARACHI], lock, host);
    const back = await rollBack(canary, undefined, host);
    expect(back).toEqual({ lock, previous: undefined, did: "canary ended" });
    expect(await runs(KARACHI)).toEqual({ policies: first, dollars: 0.15 });
    const again = await startCanary(withBudget(0.05), [KARACHI], lock, host);
    expect(again.canary!.resources.policies).toEqual(canary.canary!.resources.policies);
    // Other files get a number that nothing had before, also after a rollback.
    await rollBack(again, undefined, host);
    const other = await startCanary(withBudget(0.07), [KARACHI], lock, host);
    expect(other.canary!.resources.policies!.version).toBeGreaterThan(again.canary!.resources.policies!.version);
    await rollBack(other, undefined, host);
  });

  it("a session that has begun ends on the version it began with", async () => {
    let release: Promise<Lock> | undefined;
    world(async () => {
      lock = await (release ??= startCanary(withBudget(0.04), [KARACHI], lock, host));
      return submit(triageOf(KARACHI));
    });
    const events = await eventsIn(await api("POST", "sessions", await sessionFor(KARACHI)));
    expect(last(events, "session.started")).toMatchObject({ policies: { version: first }, budget: { dollars: 0.15 } });
    expect(last(events, "session.ended")!.accepted).toBe(true);
    ({ lock } = await rollBack(lock, undefined, host));
  });

  it("refuses to begin without a change, twice, or over a change that the lock file does not know", async () => {
    await expect(startCanary(files(), [KARACHI], lock, host)).rejects.toThrow("nothing to release");
    await expect(releaseToAll(lock, host)).rejects.toThrow("no canary");
    const canary = await startCanary(withBudget(0.05), [KARACHI], lock, host);
    await expect(startCanary(withBudget(0.06), [LAHORE], canary, host)).rejects.toThrow("already");
    await expect(startCanary(withBudget(0.06), [LAHORE], lock, host)).rejects.toThrow("does not know");
    // "apply" can't change what is live under a canary.
    await expect(host.put("policies", withBudget(0.06).policies, first)).rejects.toThrow("a canary is on");
    await expect(releaseToAll({ ...canary, resources: { ...canary.resources, policies: { ...lock.resources.policies!, version: 99 } } }, host)).rejects.toThrow("changed outside");
    await rollBack(canary, undefined, host);
  });

  it("goes on when the host did it and its answer was lost", async () => {
    const canary = await startCanary(withBudget(0.05), [KARACHI], lock, host);
    const all = await releaseToAll(canary, host);
    expect(await releaseToAll(canary, host)).toEqual(all);
    ({ lock } = await rollBack(all.lock, all.previous, host));
  });

  it("the host takes only versions that exist, that fit together, and from somebody who saw what is live", async () => {
    const live = { agent: lock.resources.agent!.version, environment: lock.resources.environment!.version, policies: first };
    expect((await api("PUT", "canary", { org_ids: [KARACHI], versions: { ...live, policies: 900 } })).status).toBe(409);
    expect((await api("PUT", "live", { versions: live, expected: { ...live, policies: 900 } })).status).toBe(409);
    expect((await api("PUT", "canary", { org_ids: [], versions: live })).status).toBe(400);
    expect((await api("DELETE", "canary", undefined, "another-key-of-more-than-32-characters-long")).status).toBe(401);
    const other = await host.add("environment", { ...files().environment, network: { allowed_hosts: ["elsewhere.example"] } });
    const refused = await api("PUT", "canary", { org_ids: [KARACHI], versions: { ...live, environment: other.version } });
    expect([refused.status, await refused.text()]).toEqual([409, expect.stringContaining("must be the connector's")]);
    expect(await host.canary()).toBeNull();
  });
});

describe("the model of each part", () => {
  it("each model is called with its own effort, and the subagent with its own model and price", async () => {
    const next = files();
    next.agent.models = { triage: { provider: "groq", id: "openai/gpt-oss-120b", effort: "high" }, investigator: { provider: "groq", id: "openai/gpt-oss-20b", effort: "low" }, reader: next.agent.models.reader, dreamer: next.agent.models.reader };
    const canary = await startCanary(next, [KARACHI], lock, host);
    const { careful } = await import("./fake-world.ts");
    const { seen } = world(careful);
    const hard = triageOf(KARACHI).documents.filter((d) => d.decision === "needs a person").map((d) => d.document);
    const events = await eventsIn(await api("POST", "sessions", { ...(await sessionFor(KARACHI)), documents: hard }));
    const used = new Set(seen.filter((r) => r.host === "api.groq.com").map((r) => JSON.parse(r.body)).map((b) => `${b.model} ${b.reasoning_effort} ${b.max_completion_tokens}`));
    expect(used).toEqual(new Set(["openai/gpt-oss-120b high 8000", "openai/gpt-oss-20b low 8000"]));
    expect(last(events, "session.started")).toMatchObject({ model: "openai/gpt-oss-120b, effort high", investigator_model: "openai/gpt-oss-20b, effort low" });
    // 1000 tokens in and 100 out, at each model's own price.
    const costs = events.flatMap((e) => (e.type === "model.completed" ? [[e.parent !== undefined, Number(e.dollars.toFixed(9))]] : []));
    expect(new Set(costs.map(String))).toEqual(new Set(["false,0.000401", "true,0.000206"]));
    await rollBack(canary, undefined, host);
  });
});
