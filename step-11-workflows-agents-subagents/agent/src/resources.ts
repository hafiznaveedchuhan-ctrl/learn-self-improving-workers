import { z } from "zod";
import { PRICES } from "./prices.ts";
import { ContextEditing } from "./context.ts";
import { INVESTIGATE } from "./exceptions.ts";
import { JOB_TOOLS, SUBMIT_PART } from "./job-names.ts";
import { PROPOSE } from "./proposals.ts";
import { SUBMIT } from "./submit.ts";
import { AP_TOOLS } from "./tools.ts";

// The three files a reviewer reads. The host refuses anything that breaks these rules,
// also when it did not come from the apply script.

export const KINDS = ["agent", "environment", "policies"] as const;
export type Kind = (typeof KINDS)[number];

const name = z.string().regex(/^[a-z0-9-]{1,60}$/);
const ToolName = z.enum([...AP_TOOLS, PROPOSE, SUBMIT, ...JOB_TOOLS, INVESTIGATE]);
/** The steps of an ordinary triage, inside the instructions. */
export const HOW_TO_WORK = /<how_to_work>[\s\S]*<\/how_to_work>/;
const budget = (most: { turns: number; dollars: number; seconds: number }) => z.strictObject({ turns: z.int().positive().max(most.turns), dollars: z.number().positive().max(most.dollars), seconds: z.number().positive().max(most.seconds) });

export const AgentConfig = z.strictObject({
  name,
  model: z.strictObject({ provider: z.enum(["groq", "anthropic"]), id: z.string() }).refine((m) => PRICES.models[m.id], "prices.json has no price for this model, so its cost can't be capped"),
  instructions: z.string().regex(HOW_TO_WORK, "the text has no <how_to_work> part for a month-end job to replace"),
  /** Takes the place of <how_to_work> in a month-end job, so that no run reads the steps of the other kind. */
  month_end_instructions: z.string().min(1),
  /** The same, for the session that decides what a payment run could not settle by code. */
  exceptions_instructions: z.string().min(1),
  /** The same, for the subagent. */
  investigator_instructions: z.string().min(1),
  /** Only a month-end job clears old turns. A triage keeps its findings in the context until it hands them over. */
  month_end_context: ContextEditing,
  mcp_server: z.strictObject({ name, url: z.url() }),
  tools: z.array(ToolName).min(1),
});
export const EnvironmentConfig = z.strictObject({
  name,
  network: z.strictObject({ allowed_hosts: z.array(z.string().regex(/^[a-z0-9.-]+(:\d+)?$/, "a plain host name, with no wildcard")).length(1, "exactly one host: the connector") }),
});
export const PoliciesConfig = z.strictObject({
  name,
  tools: z.partialRecord(ToolName, z.enum(["allow", "ask", "deny"])).refine((t) => t[PROPOSE] !== "allow", `${PROPOSE} never runs without a person`),
  session_budget: budget({ turns: 50, dollars: 1, seconds: 600 }),
  month_end_budget: budget({ turns: 500, dollars: 10, seconds: 14_400 }),
  /** One investigation's share of its session's budget. */
  investigation_budget: budget({ turns: 15, dollars: 0.2, seconds: 180 }),
  investigations_per_session: z.int().positive().max(20),
});
export type AgentConfig = z.infer<typeof AgentConfig>;
export type EnvironmentConfig = z.infer<typeof EnvironmentConfig>;
export type PoliciesConfig = z.infer<typeof PoliciesConfig>;

export const SCHEMAS = { agent: AgentConfig, environment: EnvironmentConfig, policies: PoliciesConfig };
export interface ConfigSet {
  agent: AgentConfig;
  environment: EnvironmentConfig;
  policies: PoliciesConfig;
}

export function parseConfig<K extends Kind>(kind: K, value: unknown): ConfigSet[K] {
  const parsed = SCHEMAS[kind].safeParse(value);
  if (!parsed.success) throw new Error(`${kind}: ${z.prettifyError(parsed.error)}`);
  return parsed.data as ConfigSet[K];
}

/** What no single file can show: that the three fit together. */
export function checkSet({ agent, environment, policies }: ConfigSet): void {
  const url = new URL(agent.mcp_server.url);
  if (url.protocol !== "https:" && url.hostname !== "localhost") throw new Error("The connector must use https.");
  if (url.host !== environment.network.allowed_hosts[0]) throw new Error(`The one allowed host must be the connector's, ${url.host}.`);
  for (const tool of [SUBMIT, SUBMIT_PART] as const)
    if (!agent.tools.includes(tool) || policies.tools[tool] !== "allow") throw new Error(`The worker must be allowed to use ${tool}: it is the only way to hand over ${tool === SUBMIT ? "a triage" : "a part of a month-end job"}.`);
  const without = agent.tools.filter((t) => !policies.tools[t]);
  if (without.length > 0) throw new Error(`policies.yaml says nothing about ${without.join(", ")}.`);
}

/** One live resource. The id stays, and every change makes a new version. */
export interface Resource<C = ConfigSet[Kind]> {
  id: string;
  version: number;
  hash: string;
  config: C;
}
export type LiveResources = { [K in Kind]?: Resource<ConfigSet[K]> };

const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => [k, canonical(v)]))
      : value;

/** The same content always gives the same hash, whatever the order of its keys. */
export async function hashOf(config: unknown): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(canonical(config))));
  return "sha256:" + [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
