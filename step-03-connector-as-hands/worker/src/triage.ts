import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { anthropicModel, anthropicRemoteModel } from "./anthropic-model.ts";
import { COMPANIES, parseCompany } from "./companies.ts";
import { chooseModel, chooseRoute, type Provider } from "./config.ts";
import { connectorSettings, getToken, openConnector } from "./connector.ts";
import { groqModel } from "./groq-model.ts";
import { groqRemoteModel } from "./groq-remote-model.ts";
import { LIMITS, RETRIES, RunBudget } from "./limits.ts";
import { runLoop } from "./loop.ts";
import { costOf, PRICES } from "./prices.ts";
import { loadMatchRule, systemPrompt } from "./prompt.ts";
import { checkCoverage, describeTurn, money, runRecord } from "./report.ts";
import type { CallModel, RemoteConnector } from "./model.ts";
import { RunTrace } from "./tracing.ts";

function modelFor(provider: Provider, model: string, apiKey: string, remote: RemoteConnector | undefined): CallModel {
  if (provider === "groq") return remote ? groqRemoteModel(model, apiKey, remote) : groqModel(model, apiKey);
  return remote ? anthropicRemoteModel(model, apiKey, remote) : anthropicModel(model, apiKey);
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { company: { type: "string" }, via: { type: "string" }, save: { type: "boolean", default: false } } });
  const company = parseCompany(values.company);
  const matchRule = loadMatchRule();
  const { provider, model } = chooseModel(process.env);
  const keyName = provider === "groq" ? "GROQ_API_KEY" : "ANTHROPIC_API_KEY";
  const apiKey = process.env[keyName];
  if (!apiKey || apiKey.startsWith("your-")) throw new Error(`${keyName} is missing from .env.`);

  const settings = connectorSettings(process.env, company);
  const route = chooseRoute(values.via, settings.url);
  // The token belongs to this company alone. That, and not a tool's input, picks the company.
  const token = await getToken(settings);
  const connector = await openConnector(settings.url, token);
  const open = await connector.openInvoices();
  const date = new Date().toISOString();
  const runId = `${date.slice(0, 19).replaceAll(":", "-")}-${company}-${randomUUID().slice(0, 8)}`;
  const trigger = "command line, by hand";
  const trace = new RunTrace({ runId, company, provider, model, trigger });
  console.log(`Triage for ${COMPANIES[company]} on ${model}, connector called by ${route === "remote" ? "the model's API" : "this program"}\n`);
  const result = await runLoop({
    system: systemPrompt(COMPANIES[company], matchRule),
    question: "Triage all open supplier documents.",
    tools: route === "remote" ? [] : connector.tools,
    callModel: modelFor(provider, model, apiKey, route === "remote" ? { url: settings.url, token } : undefined),
    costOf: (usage) => costOf(model, usage),
    budget: new RunBudget(),
    trace,
    // One remote request holds the whole tool loop, so it may use all the time the run has.
    ...(route === "remote" && { retries: { ...RETRIES, requestSeconds: LIMITS.seconds } }),
    onTurn: (turn) => console.log(describeTurn(turn)),
  });
  await connector.close();
  const traceFile = trace.save(new URL("../traces/", import.meta.url), runId);

  const problems = checkCoverage(open, result.answer);
  console.log(`\n${result.answer}\n\nStop reason: ${result.stop.reason} (${result.stop.detail})`);
  console.log(`Cost: ${money(result.dollars)} in ${result.seconds.toFixed(1)} s. See it with: npm run trace -- ${traceFile}`);
  for (const problem of problems) console.log(`Check: ${problem}`);
  if (values.save) {
    const details = { runId, company, model, route: route === "remote" ? `the model's API (${provider}), with the worker's token` : "this program, over MCP", trigger, date, pricesChecked: PRICES.checked, traceFile };
    writeFileSync(new URL("../../run.md", import.meta.url), runRecord(details, result, problems));
    console.log("Saved run.md");
  }
  if (result.stop.reason !== "finished" || problems.length > 0) process.exitCode = 1;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
