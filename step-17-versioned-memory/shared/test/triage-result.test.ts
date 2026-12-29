import assert from "node:assert/strict";
import { test } from "node:test";
import { TriageResult, triageJsonSchema } from "../src/triage-result.ts";

const compared = { document: "KF-502", order_id: "PO-1", order_lines: [{ sku: "tea", quantity: 50, unit_price: 1450 }], receipt_lines: [{ receipt_id: "GR-1", sku: "tea", quantity_received: 50 }], billed: 76000, message: "Billed at 1,520, agreed 1,450." };
const mismatch = { ...compared, decision: "mismatch", code: "price", difference: 3500 };
const person = { ...compared, decision: "needs a person", code: "duplicate", other_documents: ["KF-503"], question: "Which one is right?" };
const ok = (document: object) => TriageResult.safeParse({ documents: [document] }).success;

test("accepts the three decisions", () => {
  for (const one of [{ ...compared, decision: "match" }, mismatch, person]) assert.ok(ok(one));
  assert.ok(TriageResult.safeParse({ documents: [] }).success);
});

test("refuses a result that is not whole or that says more than it may", () => {
  const without = (from: object, key: string) => Object.fromEntries(Object.entries(from).filter(([k]) => k !== key));
  for (const key of Object.keys(mismatch)) assert.ok(!ok(without(mismatch, key)), key);
  for (const key of ["question", "other_documents"]) assert.ok(!ok(without(person, key)), key);
  assert.ok(!ok({ ...mismatch, code: "duplicate" }), "a code of another decision");
  assert.ok(!ok({ ...mismatch, code: "expensive" }), "a code nobody knows");
  assert.ok(!ok({ ...compared, decision: "match", code: "price" }), "a match with a reason");
  assert.ok(!ok({ ...mismatch, billed: "76,000" }), "an amount as text");
  assert.ok(!ok({ ...mismatch, org_id: "org_lahore_traders" }), "a company");
  assert.ok(!TriageResult.safeParse("KF-501: match [PKR 132,000]").success);
});

test("the JSON Schema uses only what strict tool use supports", () => {
  const allowed = new Set(["type", "properties", "required", "additionalProperties", "items", "anyOf", "enum", "const", "description"]);
  const walk = (node: Record<string, unknown>) => {
    for (const key of Object.keys(node)) assert.ok(allowed.has(key), key);
    if (node.anyOf) assert.ok(!("type" in node || "properties" in node));
    if (node.type === "object") {
      assert.equal(node.additionalProperties, false);
      assert.deepEqual(Object.keys(node.properties as object).sort(), [...(node.required as string[])].sort());
    }
    const children = [...Object.values((node.properties as object | undefined) ?? {}), ...((node.anyOf as object[] | undefined) ?? []), ...(node.items ? [node.items] : [])];
    for (const child of children) walk(child as Record<string, unknown>);
  };
  walk(triageJsonSchema());
});
