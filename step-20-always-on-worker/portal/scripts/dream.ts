// Asks for one dream of each company now, waits for it, and writes down what came out. The four parts must run on this computer.
//   npm run dream                          both companies
//   npm run dream -- lahore-traders        one of them
// It only puts an event into the inbox, as the weekly clock does. The portal's own job does everything else, with its budget.
// The report is run.md when a model dreamt, and run.stand-in.md when the stand-in did: only a real dream may be the step's run.md.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { close, COMPANIES, dreamOnce, managerOf, open, orgOf, PORTAL, rows, STEP, type Company } from "./local.ts";

const { positionals } = parseArgs({ allowPositionals: true });
const wanted = positionals.length === 0 ? [...COMPANIES] : positionals.map((name) => COMPANIES.find((c) => c === name) ?? fail(`The companies are ${COMPANIES.join(" and ")}.`));
function fail(why: string): never {
  throw new Error(why);
}
/** Every published version of the company and of the shared layer, with its hash. It must be the same after the dream. */
const published = async (company: Company) => JSON.stringify(await rows(company, "SELECT org_id,version,hash,manifest FROM portal.versions WHERE org_id IN ($1,'stockroom') ORDER BY org_id,version", [orgOf(company)]));

const plain = (html: string) => html.replace(/<[^>]+>/g, "").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&").trim();
/** The manager's page as Markdown, so that the report shows what a person sees. Every value stands in code marks or in a table cell. */
function asMarkdown(page: string): string {
  const main = /<main[^>]*>([\s\S]*)<\/main>/.exec(page)?.[1] ?? page.replace(/[\s\S]*<\/h1>/, "");
  const cell = (html: string) => plain(html).replace(/\s+/g, " ").replaceAll("|", "\\|");
  return main
    .replace(/[\s\S]*?<\/h1>/, "")
    .replace(/<table>([\s\S]*?)<\/table>/g, (_, table: string) => {
      const lines = [...table.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map(([, row]) => `| ${[...row!.matchAll(/<t[hd][^>]*>([\s\S]*?)<\/t[hd]>/g)].map(([, c]) => cell(c!)).join(" | ")} |`);
      return `\n\n${[lines[0], `|${" --- |".repeat(lines[0]!.split(/(?<!\\)\|/).length - 2)}`, ...lines.slice(1)].join("\n")}\n\n`;
    })
    .replace(/<h2>([\s\S]*?)<\/h2>/g, (_, title: string) => `\n\n### ${cell(title)}\n\n`)
    .replace(/<pre>([\s\S]*?)<\/pre>/g, (_, text: string) => `\n\n> ${plain(text).replace(/\s+/g, " ")}\n\n`)
    .replace(/<\/(p|summary|details)>/g, "\n\n")
    .split("\n").map((line) => (/^(\||>|#)/.test(line) ? line : plain(line))).join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

await open();
try {
  const parts: string[] = [];
  const models = new Set<string>();
  for (const company of wanted) {
    const before = await published(company);
    const row = await dreamOnce(company);
    const same = before === (await published(company));
    const own = await rows<{ session_id: string }>(company, "SELECT session_id FROM portal.runs WHERE org_id=$1 AND purpose='work' AND session_id=ANY($2)", [orgOf(company), row.sessions]);
    const isolated = own.length === row.sessions.length;
    const page = await (await fetch(`${PORTAL}/dreams/${row.id}`, { headers: { cookie: await managerOf(company) } })).text();
    if (row.dreamt_by) models.add(row.dreamt_by);
    const facts = [
      `Ended with: ${row.stop_reason}${row.why && `. ${row.why}`}`,
      `By: ${row.dreamt_by || "no model was asked"}. ${row.turns} turns, $${row.dollars.toFixed(4)}`,
      `Sessions read: ${row.sessions.length}. Proposals: ${row.candidates.length}. Sent back by code: ${row.refused}`,
      `Published versions and their hashes are the same before and after: **${same ? "yes" : "NO"}**`,
      `Every session that it read is this company's own work: **${isolated ? "yes" : "NO"}**`,
    ];
    console.log(`\n${company}\n${facts.map((f) => `- ${f.replaceAll("**", "")}`).join("\n")}\n- ${PORTAL}/dreams/${row.id}`);
    if (!same || !isolated || row.stop_reason !== "finished") process.exitCode = 1;
    parts.push(`## ${company}\n\n${facts.map((f) => `- ${f}`).join("\n")}\n\nWhat the manager sees:\n\n${asMarkdown(page)}`);
  }
  const real = models.size > 0 && ![...models].some((m) => m.startsWith("stand-in"));
  const file = join(STEP, real ? "run.md" : "run.stand-in.md");
  writeFileSync(file, `# One dream for each company\n\n${new Date().toISOString()}, on this computer.${real ? "" : " **A stand-in dreamt, not a model.** This shows that the way of a candidate works, and nothing about what a model would find."}\n\nThe sessions are the simulated two weeks of \`npm run two-weeks\`. A dream proposes, and publishes nothing.\n\n${parts.join("\n\n")}\n`);
  console.log(`\nReport: ${file}`);
} finally {
  await close();
}
