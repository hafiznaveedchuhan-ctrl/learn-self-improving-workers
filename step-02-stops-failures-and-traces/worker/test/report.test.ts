import { expect, it } from "vitest";
import { loadCompany } from "../src/company-data.ts";
import { loadMatchRule, systemPrompt } from "../src/prompt.ts";
import { checkCoverage } from "../src/report.ts";

const data = loadCompany("karachi-foods");
const open = data.invoices.filter((i) => i.status === "open").map((i) => i.id);

it("accepts one verdict per open document, in plain or bold text", () => {
  const verdicts = ["match", "mismatch - price", "needs a person - unclear"];
  const answer = open.map((id, i) => (i % 2 ? `**${id}**: ${verdicts[i % 3]}` : `- ${id}: ${verdicts[i % 3]}`)).join("\n");
  expect(checkCoverage(data, answer)).toEqual([]);
});

it("catches a skipped, repeated or invented document", () => {
  const answer = [...open.slice(1), open[1], "KF-999"].map((id) => `${id}: match`).join("\n");
  expect(checkCoverage(data, answer)).toEqual([
    "KF-501 has no verdict",
    "KF-502 has more than one verdict",
    "KF-999 is not an open document",
  ]);
});

it("refuses to run without the learner's match rule", () => {
  expect(() => loadMatchRule("")).toThrow("not written yet");
  expect(() => loadMatchRule("TODO: write me")).toThrow("not written yet");
  expect(systemPrompt("Karachi Foods", loadMatchRule("My rule.\n"))).toContain("<match_rule>\nMy rule.\n</match_rule>");
});
