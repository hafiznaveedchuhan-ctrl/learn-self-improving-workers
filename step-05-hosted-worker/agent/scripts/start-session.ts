// Starts a hosted session, shows its events as they happen, and writes its record.
//   npm run session -- --company karachi-foods --save
//   npm run session -- --company karachi-foods --budget 0.0001        stops at its budget
//   npm run session -- --probe https://example.com                    tests the network door
//   npm run session -- --resume <session id> --approve KF-501 --reject KF-503 --because "<why>" --save
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import { parseCompany, type Company } from "../src/companies.ts";
import type { StoredEvent } from "../src/events.ts";
import { describeEvent, sessionRecord } from "../src/record.ts";
import { hostFrom, ROOT, type Host } from "./files.ts";
import { connectorSettings, getToken } from "./sign-in.ts";
import { traceOf } from "./trace.ts";

/** Prints one part's events, and returns its last one. */
async function follow(response: Response): Promise<StoredEvent | undefined> {
  let last: StoredEvent | undefined;
  let rest = "";
  for await (const chunk of response.body!.pipeThrough(new TextDecoderStream())) {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop()!;
    for (const line of lines) {
      last = JSON.parse(line) as StoredEvent;
      console.log(describeEvent(last));
    }
  }
  return last;
}

const eventsOf = async (host: Host, id: string) => (await (await host.call("GET", `sessions/${id}`)).json()) as { status: string; events: StoredEvent[] };
const tokenFor = (company: Company) => getToken(connectorSettings(process.env, company));

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      company: { type: "string" },
      budget: { type: "string" },
      probe: { type: "string" },
      resume: { type: "string" },
      approve: { type: "string", multiple: true, default: [] },
      reject: { type: "string", multiple: true, default: [] },
      because: { type: "string", default: "" },
      save: { type: "boolean", default: false },
    },
  });
  const host = hostFrom(process.env);
  const budget = values.budget === undefined ? {} : { budget_dollars: Number(values.budget) };

  let id = values.resume;
  let company: Company | undefined;
  let response: Response;
  if (id !== undefined) {
    const start = (await eventsOf(host, id)).events[0];
    if (start?.type !== "session.started") throw new Error("That session has no events.");
    company = parseCompany(start.company);
    response = await host.call("POST", `sessions/${id}/answers`, { token: await tokenFor(company), approve: values.approve, reject: values.reject, because: values.because });
  } else {
    if (values.probe === undefined) company = parseCompany(values.company);
    response = await host.call("POST", "sessions", { ...(company ? { company, token: await tokenFor(company) } : { probe_url: values.probe }), ...budget });
    id = response.headers.get("x-session-id")!;
  }
  console.log(`Session ${id}\n`);

  let last = await follow(response);
  while (last?.type === "session.waiting") {
    if (!process.stdin.isTTY) {
      console.log(`\nThese proposals wait for a person:\n${last.pending.map((p) => `- ${p.summary}`).join("\n")}`);
      console.log(`\nAnswer every one of them, for example:\n  npm run session -- --resume ${id} --approve ${last.pending[0]!.subject} --reject <invoice> --because "<why>" --save`);
      return;
    }
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    const answers = { approve: [] as string[], reject: [] as string[], because: "" };
    for (const { subject, summary } of last.pending) {
      let said = "";
      while (said !== "y" && said !== "n") said = (await terminal.question(`\n${summary}\nApprove? (y/n) `)).trim().toLowerCase();
      answers[said === "y" ? "approve" : "reject"].push(subject);
    }
    if (answers.reject.length > 0) answers.because = (await terminal.question(`Why not ${answers.reject.join(", ")}? `)).trim();
    terminal.close();
    last = await follow(await host.call("POST", `sessions/${id}/answers`, { token: await tokenFor(company!), ...answers }));
  }

  const { status, events } = await eventsOf(host, id);
  if (status !== "ended") throw new Error(`The session is ${status}. Its events so far are on the host.`);
  for (const folder of ["traces", "sessions"]) mkdirSync(join(ROOT, folder), { recursive: true });
  writeFileSync(join(ROOT, "traces", `${id}.json`), traceOf(id, events));
  const record = sessionRecord(id, events, `traces/${id}.json`);
  writeFileSync(join(ROOT, "sessions", `${id}.md`), record);
  if (values.save) writeFileSync(join(ROOT, "..", "run.md"), record);

  const end = events.at(-1);
  if (end?.type !== "session.ended") return;
  if (end.accepted) console.log(`\n${end.answer}`);
  else {
    console.log(`\nNOT handed over:\n${end.problems.map((p) => `- ${p}`).join("\n")}`);
    process.exitCode = 1;
  }
  console.log(`\nRecord: sessions/${id}.md${values.save ? " and run.md" : ""}. Trace: npm run trace -- traces/${id}.json`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
