import { z } from "zod";
import { ACTION_TOOLS } from "./actions.ts";
import { ContextEditing } from "./context.ts";
import { FOLLOW_UP, INVESTIGATE } from "./exceptions.ts";
import { JOB_TOOLS, SUBMIT_PART } from "./job-names.ts";
import { MEMORY_TOOLS } from "./memory-names.ts";
import { PartModel, seesPictures } from "./models.ts";
import { SUBMIT } from "./submit.ts";
import { AP_TOOLS } from "./tools.ts";

// The three files a reviewer reads. The host refuses anything that breaks these rules,
// also when it did not come from the apply script.

export const KINDS = ["agent", "environment", "policies"] as const;
export type Kind = (typeof KINDS)[number];

const name = z.string().regex(/^[a-z0-9-]{1,60}$/);
const ToolName = z.enum([...AP_TOOLS, ...ACTION_TOOLS, SUBMIT, ...JOB_TOOLS, INVESTIGATE, FOLLOW_UP, ...MEMORY_TOOLS]);
/** The steps of an ordinary triage, inside the instructions. */
export const HOW_TO_WORK = /<how_to_work>[\s\S]*<\/how_to_work>/;
const budget = (most: { turns: number; dollars: number; seconds: number }) => z.strictObject({ turns: z.int().positive().max(most.turns), dollars: z.number().positive().max(most.dollars), seconds: z.number().positive().max(most.seconds) });

export const AgentConfig = z.strictObject({
  name,
  /** From models.yaml. The judge is not here: only the evals run it. */
  models: z
    .strictObject({ triage: PartModel, investigator: PartModel, reader: PartModel, dreamer: PartModel })
    .refine((m) => new Set([m.triage, m.investigator, m.reader, m.dreamer].map((p) => p.provider)).size === 1, "the host holds one key, so all parts need the same provider")
    .refine((m) => seesPictures(m.reader), "the reader gets scans, and this model reads no pictures"),
  instructions: z.string().regex(HOW_TO_WORK, "the text has no <how_to_work> part for a month-end job to replace"),
  /** Takes the place of <how_to_work> in a month-end job, so that no run reads the steps of the other kind. */
  month_end_instructions: z.string().min(1),
  /** The same, for the session that decides what a payment run could not settle by code. */
  exceptions_instructions: z.string().min(1),
  /** The same, for the subagent. */
  investigator_instructions: z.string().min(1),
  /** The whole text for the reader of files. It has no match rule: it copies and decides nothing. */
  reader_instructions: z.string().min(1),
  /** The whole text for the dream, which reads finished sessions and proposes lessons. */
  dreamer_instructions: z.string().min(1),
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
  tools: z.partialRecord(ToolName, z.enum(["allow", "ask", "deny"])),
  session_budget: budget({ turns: 50, dollars: 1, seconds: 600 }),
  month_end_budget: budget({ turns: 500, dollars: 10, seconds: 14_400 }),
  /** One investigation's share of its session's budget. */
  investigation_budget: budget({ turns: 15, dollars: 0.2, seconds: 180 }),
  /** One invoice file, whatever comes of it. */
  reading_budget: budget({ turns: 5, dollars: 0.2, seconds: 180 }),
  /** One dream: what a company's learning may cost in a week. */
  dream_budget: budget({ turns: 100, dollars: 2, seconds: 840 }),
  candidates_per_dream: z.int().positive().max(20),
  investigations_per_session: z.int().positive().max(20),
  flags_per_session: z.int().positive().max(20),
  follow_ups_per_session: z.int().positive().max(40),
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
export type Versions = Record<Kind, number>;
/** A release that only some companies run. */
export interface Canary {
  org_ids: string[];
  since: string;
  resources: Required<LiveResources>;
}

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
