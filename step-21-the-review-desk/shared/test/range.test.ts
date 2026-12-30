import assert from "node:assert/strict";
import { test } from "node:test";
import { range } from "../src/range.ts";
import { Finding } from "../src/review.ts";

test("a range is wide for a few, narrow for many, and never outside 0 to 1", () => {
  assert.deepEqual(range({ right: 0, of: 0 }), [0, 1]);
  const [few, many] = [range({ right: 1, of: 10 }), range({ right: 50, of: 500 })];
  assert.ok(few[1] - few[0] > 0.3 && many[1] - many[0] < 0.06);
  assert.equal(range({ right: 0, of: 10 })[0], 0);
  assert.ok(Math.abs(range({ right: 0, of: 10 })[1] - 0.2775) < 0.001);
  assert.equal(range({ right: 10, of: 10 })[1], 1);
});
test("a finding names the kind of its error, and a correct one has none", () => {
  const because = "compared all lines";
  assert.ok(Finding.safeParse({ outcome: "correct", error: null, because }).success);
  assert.ok(Finding.safeParse({ outcome: "minor_error", error: "wrong_amount", because }).success);
  for (const bad of [{ outcome: "correct", error: "wrong_amount", because }, { outcome: "wrong", error: null, because }, { outcome: "wrong", error: "bad", because }, { outcome: "wrong", error: "wrong_amount", because: "  " }]) assert.ok(!Finding.safeParse(bad).success);
});
