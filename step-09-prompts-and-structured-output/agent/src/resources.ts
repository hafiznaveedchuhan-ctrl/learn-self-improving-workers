import { z } from "zod";
import { PRICES } from "./prices.ts";
import { PROPOSE } from "./proposals.ts";
import { SUBMIT } from "./submit.ts";
import { AP_TOOLS } from "./tools.ts";

// The three files a reviewer reads. The host refuses anything that breaks these rules,
// also when it did not come from the apply script.

export const KINDS = ["agent", "environment", "policies"] as const;
export type Kind = (typeof KINDS)[number];

const name = z.string().regex(/^[a-z0-9-]{1,60}$/);
const ToolName = z.enum([...AP_TOOLS, PROPOSE, SUBMIT]);

export const AgentConfig = z.strictObject({
  name,
  model: z.strictObject({ provider: z.enum(["groq", "anthropic"]), id: z.string() }).refine((m) => PRICES.models[m.id], "prices.json has no price for this model, so its cost can't be capped"),
  instructions: z.string().min(1),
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
  session_budget: z.strictObject({ turns: z.int().positive().max(50), dollars: z.number().positive().max(1), seconds: z.number().positive().max(600) }),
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
  if (!agent.tools.includes(SUBMIT) || policies.tools[SUBMIT] !== "allow") throw new Error(`The worker must be allowed to use ${SUBMIT}: it is the only way to hand over a triage.`);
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
