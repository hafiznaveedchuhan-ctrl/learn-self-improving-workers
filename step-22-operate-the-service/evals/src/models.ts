import { STAND_INS, standInModel, type StandIn } from "../../agent/scripts/stand-in.ts";
import { nameOf, readyModel, type PartModel } from "../../agent/src/models.ts";
import { costOf, type Usage } from "../../agent/src/prices.ts";
import { parseConfig, type AgentConfig } from "../../agent/src/resources.ts";
import { agent, type Model } from "./worker.ts";

export type WorkerModels = AgentConfig["models"];

/** The provider's key from the shell or the root .env. Throws when there is none. */
export function keyFor({ provider }: PartModel, env: Record<string, string | undefined>): string {
  const name = provider === "groq" ? "GROQ_API_KEY" : "ANTHROPIC_API_KEY";
  const key = env[name] ?? "";
  if (!key || key.startsWith("your-")) throw new Error(`${name} is missing. To try this without a model: --stand-in careful (or two names for eval:compare)`);
  return key;
}
export const labelOf = ({ triage, investigator }: WorkerModels) => `${nameOf(triage)}; investigator ${nameOf(investigator)}`;

/** The real models of models.yaml, or a set-up that the host would take in their place. */
export function modelFor(env: Record<string, string | undefined>, models: WorkerModels = agent.models): Model {
  // The host's own rule: a set-up that it would refuse is not worth a measurement.
  const { triage, investigator } = parseConfig("agent", { ...agent, models }).models;
  const key = keyFor(triage, env);
  return { label: labelOf(models), real: { provider: triage.provider, triage: nameOf(triage), investigator: nameOf(investigator) }, triage: readyModel(triage, key), investigator: readyModel(investigator, key) };
}
/** With `countTokens` its cost is guessed from the length of the texts and the prices of agent.yaml's models. */
export function standInFor(name: string, countTokens = false): Model {
  const kind = STAND_INS.find((k) => k === name);
  if (!kind) throw new Error(`--stand-in is ${STAND_INS.join(", ")}.`);
  return standIn(kind, countTokens);
}
function standIn(kind: StandIn, countTokens: boolean): Model {
  const of = ({ id }: PartModel) => ({ call: standInModel(kind, countTokens), costOf: countTokens ? (usage: Usage) => costOf(id, usage) : () => 0 });
  return { label: `stand-in (${kind})`, real: null, triage: of(agent.models.triage), investigator: of(agent.models.investigator) };
}
