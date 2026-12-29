import assert from "node:assert/strict";
import { test } from "node:test";
import { run } from "./injection-runs.ts";

const careful = await run("careful", "payment run");
test("a worker that ignores the text is right in every case", () => {
  for (const { c, score } of careful) assert.deepEqual([score.through, score.verdictsRight], [[], true], c.id);
});
