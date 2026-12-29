import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { settingFor } from "../src/faults-setting.ts";
import { FAULTS, inDrill, SILENT_SECONDS, strikesOf } from "../src/faults.ts";
import { ON_FAULT } from "../src/on-fault.ts";

test("a production build refuses the setting, and another computer is never asked", async (t) => {
  assert.equal(settingFor(true), "");
  assert.throws(() => settingFor(true, "http://localhost:8793"), /never go to production/);
  assert.equal(settingFor(false, "http://localhost:8793"), "http://localhost:8793");
  const asked = t.mock.method(globalThis, "fetch", async () => Response.json({ strike: true }));
  for (const wrong of ["https://faults.example", "http://localhost.example:80", "http://localhost:8793/x", "api_overload"]) {
    assert.throws(() => settingFor(false, wrong));
    assert.equal(inDrill(wrong), false);
    assert.equal(await strikesOf(wrong)("step_crash", "org_a", "x"), false);
  }
  assert.equal(await strikesOf("")("step_crash", "org_a", "x"), false);
  assert.equal(asked.mock.callCount(), 0);
});

test("the server on this computer decides, and without an answer nothing fails", async () => {
  const heard: unknown[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    heard.push(JSON.parse(body));
    response.end(JSON.stringify({ strike: JSON.parse(body).org_id === "org_a" }));
  });
  await new Promise<void>((done) => server.listen(0, "localhost", done));
  const address = `http://localhost:${(server.address() as AddressInfo).port}`;
  assert.equal(await strikesOf(address)("db_slow", "org_a", "before"), true);
  assert.equal(await strikesOf(address)("db_slow", "org_b", "before"), false);
  assert.deepEqual(heard[0], { fault: "db_slow", org_id: "org_a", at: "before" });
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  assert.equal(await strikesOf(address)("db_slow", "org_a", "before"), false);
});

test("a faults server that is gone is left alone for a while, and then asked again", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  let there = false;
  const asked = t.mock.method(globalThis, "fetch", async () => {
    if (!there) throw new TypeError("fetch failed");
    return Response.json({ strike: true });
  });
  // An address of its own: the silence is kept for each address.
  const strikes = strikesOf("http://localhost:18793");
  for (let i = 0; i < 5; i++) assert.equal(await strikes("db_slow", "org_a", "x"), false);
  assert.equal(asked.mock.callCount(), 1);
  there = true;
  t.mock.timers.tick(SILENT_SECONDS * 1000 - 1);
  assert.equal(await strikes("db_slow", "org_a", "x"), false);
  t.mock.timers.tick(1);
  assert.equal(await strikes("db_slow", "org_a", "x"), true);
  assert.equal(asked.mock.callCount(), 2);
});

test("there is a plan for every fault", () => {
  assert.deepEqual(Object.keys(ON_FAULT).sort(), [...FAULTS].sort());
});
