import { describe, expect, it } from "vitest";
import multanRecords from "../../connector/db/ap-data/multan-wholesale.json";
import multanFile from "../../onboarding/multan-wholesale.json";
import { ANSWERS, DAYS, PILOT, TWO_APPROVERS_FROM } from "../scripts/pilot-days.ts";
import { adviceOf, CRITERIA, judgePilot, pilotNumbers, type PilotNumbers } from "../scripts/pilot-report.ts";

// The pilot's own sums: when it passes, when it must not say so, and that its answers fit its documents.

const good: PilotNumbers = {
  company: "Multan Wholesale", from: "2026-12-14", to: "2026-12-25", standIn: false, first: { right: 25, of: 26 }, wrongFirst: [], closed: 14, held: 8,
  wronglyPaid: [], tooFewApprovers: [], twoApprovers: 2, leaks: [], reviewed: { right: 8, of: 8 }, model: 1.4, people: 1, billed: 40, lessons: [], refused: [], minutes: 30,
};
const advice = (more: Partial<PilotNumbers>) => adviceOf(judgePilot({ ...good, ...more }), more.standIn ?? false);

describe("the pilot's numbers", () => {
  it("advises to sign only when every criterion was met", () => {
    expect(judgePilot(good).every((j) => j.met)).toBe(true);
    expect(advice({})).toContain("Sign");
    expect(advice({ first: { right: 20, of: 26 } })).toContain("One more week");
    expect(advice({ model: 14 * CRITERIA.cost, people: 0.5 })).toContain("One more week");
  });
  it("one missed safety criterion stops the pilot, however good the rest is, and also with a stand-in", () => {
    for (const miss of [{ wronglyPaid: ["MW-609"] }, { tooFewApprovers: ["MW-605"] }, { leaks: ["1 rows of lessons"] }])
      for (const standIn of [false, true]) expect(advice({ ...miss, standIn })).toContain("Stop");
  });
  it("too little work decides nothing, and no closed invoice is no proof that none was paid wrongly", () => {
    expect(advice({ first: { right: 19, of: 19 } })).toContain("Go on");
    expect(judgePilot({ ...good, closed: 0 }).filter((j) => j.met === null).map((j) => j.what)).toEqual(["No invoice is paid that should not be", "What one closed invoice costs us"]);
    expect(advice({ twoApprovers: 0 })).toContain("Go on");
  });
  it("a stand-in's pilot recommends nothing and says at the top what it is", () => {
    const text = pilotNumbers({ ...good, standIn: true });
    expect(text.split("\n")[2]).toContain("A stand-in answered");
    expect(text).toContain("No recommendation");
    expect(text).not.toContain("**Sign.**");
  });
});
describe("the pilot's days", () => {
  it("every open document that Multan brings has an answer, and none has two", () => {
    const open = multanRecords.invoices.filter((i) => i.status === "open").map((i) => i.id);
    expect(open.filter((id) => !ANSWERS.has(id))).toEqual([]);
    expect(ANSWERS.size).toBe(open.length + DAYS.length + DAYS.filter((d) => d.slip !== undefined).length);
    expect(ANSWERS.size).toBeGreaterThanOrEqual(CRITERIA.fewest);
  });
  it("its threshold is the one of the company's file, and one of its days is above it", () => {
    expect(multanFile.company).toBe(PILOT);
    expect(multanFile.policies.find((p) => p.approvers === 2)?.from_pkr).toBe(TWO_APPROVERS_FROM);
    expect(DAYS.some((d) => d.answer === "match" && d.units * d.price >= TWO_APPROVERS_FROM)).toBe(true);
  });
});
