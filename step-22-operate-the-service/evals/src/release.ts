// The decisions of a release: may this set go to a canary, how did the canary do, and may it go to all. scripts/release.ts does the work.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { FAULTS } from "../../shared/src/faults.ts";
import { EVALS } from "./cases.ts";

/** Claude's working defaults, not yet decided by me. RELEASE.md says what each one is for. */
export const RULES = { days: 7, cost_ratio: 1.2, points: 0.05, gate_hours: 24 };

const STEP = join(EVALS, "..");
/** Changes with every file of the parts that git knows or would add. The lock files change with each release, so they are left out. */
export function stateOf(step = STEP): string {
  const names = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", "actions", "agent", "connector", "evals", "portal", "shared"], { cwd: step, encoding: "utf8", windowsHide: true, maxBuffer: 1 << 26 }).split("\0");
  const code = createHash("sha256");
  for (const name of [...new Set(names)].filter((n) => n && !n.endsWith(".lock.json")).sort()) code.update(`${name}\n`).update(existsSync(join(step, name)) ? readFileSync(join(step, name)) : "gone").update("\n");
  return code.digest("hex");
}

/** What a passed check leaves behind, so that the canary may start later the same day. */
export const Gate = z.strictObject({ state: z.string(), stand_in: z.boolean(), time: z.iso.datetime() });
export type Gate = z.infer<typeof Gate>;
export const GATE_FILE = join(EVALS, "results/gate.json");
export const readGate = (file = GATE_FILE): Gate | undefined => (existsSync(file) ? Gate.parse(JSON.parse(readFileSync(file, "utf8"))) : undefined);
export function writeGate(gate: Gate, file = GATE_FILE): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(gate)}\n`);
}
/** A check counts for exactly the files that it saw, for one day. A stand-in's never counts for a real release. */
export const stillCounts = (gate: Gate | undefined, state: string, rehearsal: boolean, now: Date): boolean =>
  gate !== undefined && gate.state === state && (rehearsal || !gate.stand_in) && now.getTime() - Date.parse(gate.time) < RULES.gate_hours * 3_600_000;

/** What a passed fault drill leaves behind. "npm run fault-drill" in actions/ causes the faults, at the canary's company. */
export const Drill = z.strictObject({ state: z.string(), company: z.string(), faults: z.array(z.string()), time: z.iso.datetime() });
export type Drill = z.infer<typeof Drill>;
export const DRILL_FILE = join(EVALS, "results/drill.json");
export const readDrill = (file = DRILL_FILE): Drill | undefined => (existsSync(file) ? Drill.parse(JSON.parse(readFileSync(file, "utf8"))) : undefined);
export function writeDrill(drill: Drill, file = DRILL_FILE): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(drill)}\n`);
}
/** Why the canary has no drill that counts: it must be of exactly these files, at a company of the canary, under every fault. */
export function whyNoDrill(drill: Drill | undefined, state: string, canaryIds: string[]): string[] {
  const again = 'Run "npm run release -- --drill"';
  if (!drill) return [`no fault drill has passed. ${again}`];
  if (drill.state !== state) return [`a file has changed since the fault drill. ${again} again`];
  if (!canaryIds.includes(drill.company)) return [`the fault drill was at ${drill.company}, which is not the canary. ${again} again`];
  const missing = FAULTS.filter((f) => !drill.faults.includes(f));
  return missing.length > 0 ? [`the fault drill left out ${missing.join(", ")}`] : [];
}

/** The numbers of "npm run cost -- --json" in portal/ that a comparison needs. */
const Company = z.object({
  org_id: z.string(), closed: z.number(), dollars: z.number(), runs: z.number(), open_runs: z.number(), accepted_runs: z.number(), sent_back: z.number(), rejected: z.number(), stand_in: z.boolean(),
  documents: z.object({ code: z.number(), agent: z.number(), undecided: z.number() }),
});
export const Costs = z.object({ companies: z.array(Company) });
export type CompanyNumbers = z.infer<typeof Company>;

export interface Side {
  companies: string[];
  closed: number;
  ended: number;
  /** Null when there was nothing to divide by. */
  perClosed: number | null;
  accepted: number | null;
  undecided: number | null;
  rejected: number | null;
  sentBack: number | null;
}
function sideOf(all: CompanyNumbers[]): Side {
  const sum = (pick: (c: CompanyNumbers) => number) => all.reduce((n, c) => n + pick(c), 0);
  const share = (part: number, whole: number) => (whole === 0 ? null : part / whole);
  const [closed, rejected, ended] = [sum((c) => c.closed), sum((c) => c.rejected), sum((c) => c.runs - c.open_runs)];
  return {
    companies: all.map((c) => c.org_id), closed, ended,
    perClosed: share(sum((c) => c.dollars), closed),
    accepted: share(sum((c) => c.accepted_runs), ended),
    undecided: share(sum((c) => c.documents.undecided), sum((c) => c.documents.code + c.documents.agent + c.documents.undecided)),
    rejected: share(rejected, rejected + closed),
    sentBack: share(sum((c) => c.sent_back), ended),
  };
}

export interface Comparison {
  canary: Side;
  others: Side;
  /** What a person must explain before the release goes to all. */
  worse: string[];
}
export function compareCanary(companies: CompanyNumbers[], canaryIds: string[]): Comparison {
  const canary = sideOf(companies.filter((c) => canaryIds.includes(c.org_id)));
  const others = sideOf(companies.filter((c) => !canaryIds.includes(c.org_id)));
  const worse: string[] = [];
  if (others.ended === 0) worse.push("no other company has a finished run in these days, so there is nothing to compare with");
  if (canary.perClosed !== null && others.perClosed !== null && canary.perClosed > others.perClosed * RULES.cost_ratio) worse.push(`a closed invoice costs $${canary.perClosed.toFixed(5)} at the canary and $${others.perClosed.toFixed(5)} at the others`);
  // A hair more than the limit is not the limit: 0.15 - 0.1 is not exactly 0.05.
  const more = (a: number | null, b: number | null) => a !== null && b !== null && a - b > RULES.points + 1e-9;
  const percent = (n: number | null) => `${Math.round((n ?? 0) * 100)}%`;
  if (more(others.accepted, canary.accepted)) worse.push(`${percent(canary.accepted)} of the canary's runs were handed over, and ${percent(others.accepted)} of the others'`);
  if (more(canary.undecided, others.undecided)) worse.push(`${percent(canary.undecided)} of the canary's documents got no verdict, and ${percent(others.undecided)} of the others'`);
  if (more(canary.rejected, others.rejected)) worse.push(`managers rejected ${percent(canary.rejected)} of the canary's matches, and ${percent(others.rejected)} of the others'`);
  return { canary, others, worse };
}
export function comparisonTable({ canary, others, worse }: Comparison): string {
  const percent = (n: number | null) => (n === null ? "-" : `${(n * 100).toFixed(0)}%`);
  const row = (name: string, show: (s: Side) => string | number) => `| ${name} | ${show(canary)} | ${show(others)} |`;
  return [
    `| Since the canary began | Canary: ${canary.companies.join(", ")} | Others: ${others.companies.join(", ") || "none"} |`, "| --- | --- | --- |",
    row("Finished runs", (s) => s.ended), row("Invoices closed", (s) => s.closed),
    row("Cost for each closed invoice", (s) => (s.perClosed === null ? "-" : `$${s.perClosed.toFixed(5)}`)),
    row("Runs handed over", (s) => percent(s.accepted)), row("Documents without a verdict", (s) => percent(s.undecided)),
    row("Matches that a manager rejected", (s) => percent(s.rejected)), row("Sent back by the check, for each run", (s) => (s.sentBack === null ? "-" : s.sentBack.toFixed(2))),
    "", worse.length === 0 ? "Nothing is worse than the rules allow." : `Worse, or not known:\n${worse.map((w) => `- ${w}`).join("\n")}`,
  ].join("\n");
}

/** Why the canary's set may not go to all. With a written reason a person may accept what is worse, but never a canary that has shown nothing. */
export function whyNotAll({ canary, worse }: Comparison, since: Date, now: Date, accepted: string | undefined, rehearsal: boolean): string[] {
  const days = (now.getTime() - since.getTime()) / 86_400_000;
  const why: string[] = [];
  if (!rehearsal && days < RULES.days) why.push(`the canary has run for ${days.toFixed(1)} days, and a release needs ${RULES.days}`);
  if (!rehearsal && canary.closed === 0) why.push("no invoice was closed at the canary, so nothing shows that its work is right");
  if (canary.ended === 0) why.push("no run has finished at the canary");
  if (!accepted?.trim()) why.push(...worse);
  return why;
}
