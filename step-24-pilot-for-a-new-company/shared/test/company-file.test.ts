import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { readCompanyFile } from "../../scripts/company-file.ts";
import { stepsFor } from "../../scripts/onboard.ts";
import { APPROVED_ACTIONS, isCompanyName, parseCompanyFile, titleOf } from "../src/company-file.ts";

const text = readFileSync(join(import.meta.dirname, "../../onboarding/multan-wholesale.json"), "utf8");
const multan = readCompanyFile("multan-wholesale");
type Raw = Record<string, any>;
const problems = (change: (file: Raw) => void, company = "multan-wholesale"): string => {
  const file = JSON.parse(text) as Raw;
  change(file);
  try {
    parseCompanyFile(JSON.stringify(file), company);
    return "";
  } catch (error) {
    return (error as Error).message;
  }
};

test("Multan's file is good, and says who approves every action", () => {
  assert.equal(problems(() => {}), "");
  assert.equal(titleOf("multan-wholesale"), multan.name);
  for (const action of APPROVED_ACTIONS) assert.ok(multan.policies.some((p) => p.rule === "approvals" && p.action === action));
});

test("a short name is safe in a path, an id and an address", () => {
  for (const good of ["multan-wholesale", "a"]) assert.ok(isCompanyName(good));
  for (const bad of ["", "stockroom", "Multan", "multan_wholesale", "../x", "a--b", "-a", "a-", "a'b", "multan-wholesale\n", "a".repeat(41)]) {
    assert.equal(isCompanyName(bad), false, bad);
    assert.throws(() => readCompanyFile(bad), /Name one company/);
  }
  assert.throws(() => readCompanyFile("nobody-knows"), /There is no onboarding\/nobody-knows\.json/);
});

test("a bad file is refused, and the error names what is wrong", () => {
  const policy = (f: Raw, id: string) => f.policies.find((p: Raw) => p.id === id);
  const cases: [string, (f: Raw) => void, RegExp][] = [
    ["another company's file", (f) => (f.company = "lahore-traders"), /it is about lahore-traders/],
    ["a zone that isn't there", (f) => (f.time_zone = "Asia/Multan"), /time_zone: there is no such time zone/],
    ["no such morning", (f) => (f.morning = "8:00"), /morning/],
    ["a field that nobody reads", (f) => (f.discount = 5), /discount/],
    ["one person twice", (f) => f.people.push(f.people[0]), /owner@multan-wholesale\.example is there twice/],
    ["two people with one id", (f) => f.people.push({ role: "clerk", name: "X", email: "owner@elsewhere.example" }), /two people would get the id/],
    ["no clerk", (f) => (f.people = f.people.filter((p: Raw) => p.role !== "clerk")), /nobody is a clerk/],
    ["more approvers than people", (f) => (f.people = f.people.filter((p: Raw) => p.role !== "owner")), /pay-2 needs 2 approvers, and only 1/],
    ["money without a person", (f) => (policy(f, "pay-1").approvers = 0), /policies\.0\.approvers/],
    ["an amount below which nobody decides", (f) => (policy(f, "pay-1").from_pkr = 100), /who approves mark_ready_to_pay from PKR 0/],
    ["a rule for one supplier only", (f) => (policy(f, "credit-1").supplier = "Bosan Packaging"), /who approves apply_supplier_credit/],
    ["no way to take a payment back", (f) => (f.policies = f.policies.filter((p: Raw) => p.id !== "withdraw-1")), /who approves withdraw_payment_mark/],
    ["a rule twice", (f) => f.policies.push(policy(f, "pay-1")), /the policy pay-1 is there twice/],
    ["two limits over an order", (f) => f.policies.push({ ...policy(f, "over-order"), id: "over-2" }), /one over_order rule/],
  ];
  for (const [what, change, message] of cases) assert.match(problems(change), message, what);
  assert.throws(() => parseCompanyFile("{", "multan-wholesale"), /is not JSON/);
});

test("onboarding runs each part's own script: the rules before the clock, and Stripe only when asked for", () => {
  const names = (steps: { part: string; args: string[] }[]) => steps.map((s) => `${s.part}/${s.args[0]}`);
  assert.deepEqual(names(stepsFor(multan, {}, {})), ["connector/scripts/provision.ts", "actions/scripts/policies.ts", "portal/scripts/enroll.ts", "portal/scripts/onboarded.ts"]);
  assert.deepEqual(names(stepsFor(multan, { records: true, stripe: true }, {})), ["connector/scripts/provision.ts", "connector/scripts/records.ts", "actions/scripts/policies.ts", "portal/scripts/enroll.ts", "actions/scripts/billing-setup.ts", "portal/scripts/onboarded.ts"]);
  assert.deepEqual(stepsFor(multan, {}, {})[2]!.args.slice(1), ["multan-wholesale", "--zone", "Asia/Karachi", "--morning", "08:00", "--budget", "25.00", "--plan", "standard"]);
});

test("a company is never half on this computer and half in a deployed service", () => {
  const both = { ACTIONS_OWNER_URL: "x", PORTAL_DATABASE_URL: "x" };
  const origin = "https://connector.example";
  assert.throws(() => stepsFor(multan, {}, { ACTIONS_OWNER_URL: "x" }), /points to another database/);
  assert.throws(() => stepsFor(multan, { target: "staging", origin }, { ACTIONS_OWNER_URL: "x" }), /Set PORTAL_DATABASE_URL/);
  assert.throws(() => stepsFor(multan, { target: "staging" }, both), /--origin/);
  assert.throws(() => stepsFor(multan, { target: "staging", origin, records: true }, both), /made up/);
  assert.throws(() => stepsFor(multan, { target: "prod", origin }, both), /--target/);
  assert.deepEqual(stepsFor(multan, { target: "staging", origin }, both)[0]!.args, ["scripts/provision.ts", "--company", "multan-wholesale", "--target", "staging", "--origin", origin]);
});
