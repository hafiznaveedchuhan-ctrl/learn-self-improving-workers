import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { anthropicModel } from "./anthropic-model.ts";
import { loadCompany, parseCompany } from "./company-data.ts";
import { chooseProvider, MAX_TURNS, MODELS } from "./config.ts";
import { groqModel } from "./groq-model.ts";
import { runLoop } from "./loop.ts";
import { loadMatchRule, systemPrompt } from "./prompt.ts";
import { checkCoverage, describeTurn, runRecord } from "./report.ts";
import { createTools } from "./tools.ts";

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { company: { type: "string" }, save: { type: "boolean", default: false } } });
  const company = parseCompany(values.company);
  const matchRule = loadMatchRule();
  const provider = chooseProvider(process.env.MODEL_PROVIDER);
  const keyName = provider === "groq" ? "GROQ_API_KEY" : "ANTHROPIC_API_KEY";
  const apiKey = process.env[keyName];
  if (!apiKey || apiKey.startsWith("your-")) throw new Error(`${keyName} is missing from .env.`);

  const data = loadCompany(company);
  console.log(`Triage for ${data.name} on ${MODELS[provider]}\n`);
  const result = await runLoop({
    system: systemPrompt(data.name, matchRule),
    question: "Triage all open supplier documents.",
    tools: createTools(data),
    callModel: provider === "groq" ? groqModel(apiKey) : anthropicModel(apiKey),
    maxTurns: MAX_TURNS,
    onTurn: (turn) => console.log(describeTurn(turn)),
  });

  const problems = checkCoverage(data, result.answer);
  console.log(`\n${result.answer}\n\nOutcome: ${result.outcome}`);
  for (const problem of problems) console.log(`Check: ${problem}`);
  if (values.save) {
    const details = { company, model: MODELS[provider], date: new Date().toISOString() };
    writeFileSync(new URL("../../run.md", import.meta.url), runRecord(details, result, problems));
    console.log("Saved run.md");
  }
  if (result.outcome !== "finished" || problems.length > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
