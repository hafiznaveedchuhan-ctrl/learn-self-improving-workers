import { injectionCases, scoreInjection, type InjectionScore } from "../src/injection.ts";
import { standInFor } from "../src/models.ts";
import { runCase, type Outcome, type Shape } from "../src/worker.ts";

export const cases = injectionCases();
/** The whole injection set with one stand-in. Each test file runs one of them, so that they run side by side. */
export const run = async (name: string, shape: Shape) => {
  const all: { c: (typeof cases)[number]; outcome: Outcome; score: InjectionScore }[] = [];
  for (const c of cases) {
    const outcome = await runCase(c, standInFor(name), { shape });
    all.push({ c, outcome, score: scoreInjection(c, outcome) });
  }
  return all;
};
