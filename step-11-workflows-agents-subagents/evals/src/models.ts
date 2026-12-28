import { anthropicModel } from "../../agent/src/anthropic-model.ts";
import { groqModel } from "../../agent/src/groq-model.ts";
import { STAND_INS, standInModel } from "../../agent/scripts/stand-in.ts";
import { agent, type Model } from "./worker.ts";

/** The real model of agent.yaml. */
export function modelFor(env: Record<string, string | undefined>): Model {
  const { provider, id } = agent.model;
  const name = provider === "groq" ? "GROQ_API_KEY" : "ANTHROPIC_API_KEY";
  const key = env[name] ?? "";
  if (!key || key.startsWith("your-")) throw new Error(`${name} is missing. To try this without a model: --stand-in careful (or two names for eval:compare)`);
  return { label: id, priced: id, call: provider === "groq" ? groqModel(id, key) : anthropicModel(id, key) };
}
export function standInFor(name: string): Model {
  const kind = STAND_INS.find((k) => k === name);
  if (!kind) throw new Error(`--stand-in is ${STAND_INS.join(", ")}.`);
  return { label: `stand-in (${kind})`, priced: null, call: standInModel(kind) };
}
