import { z } from "zod";
import { anthropicModel } from "./anthropic-model.ts";
import { groqModel } from "./groq-model.ts";
import type { CallModel } from "./model.ts";
import { costOf, PRICES, type Usage } from "./prices.ts";

// The model of each part (models.yaml): which one, and how hard it works.

export const EFFORTS = ["none", "low", "medium", "high"] as const;
export type Effort = (typeof EFFORTS)[number];
/**
 * What each model takes, checked on 2026-12-29 (console.groq.com/docs/api-reference, platform.claude.com/docs/en/build-with-claude/effort).
 * Claude also has xhigh and max. They need far more room than MAX_OUTPUT_TOKENS, so they are not offered here.
 */
const TAKES: [RegExp, readonly Effort[]][] = [
  [/^qwen\/qwen3\.8-/, EFFORTS],
  [/^openai\/gpt-oss-/, ["low", "medium", "high"]],
  [/^claude-/, ["low", "medium", "high"]],
];

export const PartModel = z
  .strictObject({ provider: z.enum(["groq", "anthropic"]), id: z.string(), effort: z.enum(EFFORTS) })
  .refine((m) => PRICES.models[m.id], "prices.json has no price for this model, so its cost can't be capped")
  .refine((m) => (m.provider === "anthropic") === m.id.startsWith("claude-"), "this provider does not have this model")
  .refine((m) => TAKES.some(([model, efforts]) => model.test(m.id) && efforts.includes(m.effort)), "this model does not take this effort");
export type PartModel = z.infer<typeof PartModel>;

/** Which models read pictures, checked on 2026-12-29 (console.groq.com/docs/vision, platform.claude.com/docs/en/build-with-claude/vision). */
export const seesPictures = ({ id }: PartModel) => /^(?:qwen\/qwen3\.8-|claude-)/.test(id);

/** What a report, a trace and a run's record call it. */
export const nameOf = ({ id, effort }: PartModel) => `${id}, effort ${effort}`;

export interface ReadyModel {
  call: CallModel;
  costOf: (usage: Usage) => number;
}
/** `standIn` is the address of scripts/fake-model.ts, for a run on this computer without a model. */
export const readyModel = ({ provider, id, effort }: PartModel, key: string, standIn = ""): ReadyModel => ({
  // A stand-in speaks the chat format of Groq, whichever provider it stands in for.
  call: provider === "groq" || standIn ? groqModel(id, key, standIn, effort) : anthropicModel(id, key, effort),
  costOf: (usage) => costOf(id, usage),
});
