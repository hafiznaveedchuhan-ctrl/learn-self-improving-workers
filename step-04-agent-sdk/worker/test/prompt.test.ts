import { expect, it } from "vitest";
import { loadMatchRule, systemPrompt } from "../src/prompt.ts";

it("refuses to run without the learner's match rule", () => {
  expect(() => loadMatchRule("")).toThrow("not written yet");
  expect(() => loadMatchRule("TODO: write me")).toThrow("not written yet");
  expect(systemPrompt("Karachi Foods", loadMatchRule("My rule.\n"))).toContain("<match_rule>\nMy rule.\n</match_rule>");
});
