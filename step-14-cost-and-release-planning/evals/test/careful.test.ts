import assert from "node:assert/strict";
import { test } from "node:test";
import { belowTarget } from "../src/summary.ts";
import { all, once } from "./whole-set.ts";

test("a worker that is always right reaches every target", async () => {
  assert.deepEqual(belowTarget(await all("careful"), once), []);
});
