import { z } from "zod";
import file from "../prices.json" with { type: "json" };

const price = z.number().positive(); // A cap on tokens priced at zero never stops anything.
const PriceFile = z.object({
  version: z.number(),
  checked: z.iso.date(),
  models: z.record(z.string(), z.object({ input: price, cacheRead: price, cacheWrite: price, output: price })),
});
export const PRICES = PriceFile.parse(file);

export interface Usage {
  /** Every input token, including the cached ones. */
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

export function costOf(model: string, usage: Usage): number {
  const p = PRICES.models[model];
  if (!p) throw new Error(`prices.json has no price for ${model}. Without one there is no cost cap.`);
  const fresh = usage.inputTokens - usage.cacheReadTokens - usage.cacheWriteTokens;
  return (
    (fresh * p.input + usage.cacheReadTokens * p.cacheRead + usage.cacheWriteTokens * p.cacheWrite + usage.outputTokens * p.output) /
    1_000_000
  );
}
