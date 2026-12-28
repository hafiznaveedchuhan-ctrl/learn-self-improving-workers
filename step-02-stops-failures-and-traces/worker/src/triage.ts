import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { anthropicModel } from "./anthropic-model.ts";
import { loadCompany, parseCompany } from "./company-data.ts";
import { chooseModel } from "./config.ts";
import { groqModel } from "./groq-model.ts";
import { RunBudget } from "./limits.ts";
import { runLoop } from "./loop.ts";
import { costOf, PRICES } from "./prices.ts";
import { loadMatchRule, systemPrompt } from "./prompt.ts";
import { checkCoverage, describeTurn, money, runRecord } from "./report.ts";
import { createTools } from "./tools.ts";
import { RunTrace } from "./tracing.ts";

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { company: { type: "string" }, save: { type: "boolean", default: false } } });
  const company = parseCompany(values.company);
  const matchRule = loadMatchRule();
  const { provider, model } = chooseModel(process.env);
  const keyName = provider === "groq" ? "GROQ_API_KEY" : "ANTHROPIC_API_KEY";
  const apiKey = process.env[keyName];
  if (!apiKey || apiKey.startsWith("your-")) throw new Error(`${keyName} is missing from .env.`);

  const data = loadCompany(company);
  const date = new Date().toISOString();
  const runId = `${date.slice(0, 19).replaceAll(":", "-")}-${company}-${randomUUID().slice(0, 8)}`;
  const trigger = "command line, by hand";
  const trace = new RunTrace({ runId, company, provider, model, trigger });
  console.log(`Triage for ${data.name} on ${model}\n`);
  const result = await runLoop({
    system: systemPrompt(data.name, matchRule),
    question: "Triage all open supplier documents.",
    tools: createTools(data),
    callModel: provider === "groq" ? groqModel(model, apiKey) : anthropicModel(model, apiKey),
    costOf: (usage) => costOf(model, usage),
    budget: new RunBudget(),
    trace,
    onTurn: (turn) => console.log(describeTurn(turn)),
  });
  const traceFile = trace.save(new URL("../traces/", import.meta.url), runId);

  const problems = checkCoverage(data, result.answer);
  console.log(`\n${result.answer}\n\nStop reason: ${result.stop.reason} (${result.stop.detail})`);
  console.log(`Cost: ${money(result.dollars)} in ${result.seconds.toFixed(1)} s. See it with: npm run trace -- ${traceFile}`);
  for (const problem of problems) console.log(`Check: ${problem}`);
  if (values.save) {
    const details = { runId, company, model, trigger, date, pricesChecked: PRICES.checked, traceFile };
    writeFileSync(new URL("../../run.md", import.meta.url), runRecord(details, result, problems));
    console.log("Saved run.md");
  }
  if (result.stop.reason !== "finished" || problems.length > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
