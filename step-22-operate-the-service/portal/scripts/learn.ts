// What four-weeks.ts and review-weeks.ts do to learn: a dream of each company, the regression runs and the answers of the people.
import { execFile } from "node:child_process";
import { join } from "node:path";
import { sourcesOf } from "./cost-sources.ts";
import { COMPANIES, dreamOnce, orgOf, owner, PORTAL, ring, rows, STEP, wait, type Company } from "./local.ts";

const each = <T>(use: (company: Company) => Promise<T>) => Promise.all(COMPANIES.map(use));

/** Waits until accounting has confirmed what was approved, so that it counts on its own day. */
export async function booked(company: Company, documents: string[]): Promise<void> {
  if (documents.length === 0) return;
  for (const deadline = Date.now() + 60_000; ; await wait(0.5)) {
    const { states } = (await sourcesOf(orgOf(company)).actions("states", { org_id: orgOf(company), documents })) as { states: { status: string }[] };
    if (!states.some((s) => s.status === "done")) return;
    if (Date.now() > deadline) throw new Error(`${company}: accounting has not confirmed ${documents.join(", ")} within a minute.`);
  }
}
/** The dreams of both companies, and everything that the promotion protocol does with what they propose. */
export async function learn(managers: Record<Company, string>): Promise<string[]> {
  for (const company of COMPANIES) {
    const dream = await dreamOnce(company);
    if (dream.stop_reason !== "finished") throw new Error(`${company}: the dream ended with "${dream.stop_reason}". ${dream.why}`);
  }
  const lessons = () => each((company) => rows<{ id: string; layer: string; title: string; status: string; why: string }>(company, "SELECT id,layer,title,status,why FROM portal.lessons WHERE org_id=$1 ORDER BY created_at", [orgOf(company)])).then((all) => all.flat());
  const until = async (done: (all: Awaited<ReturnType<typeof lessons>>) => boolean) => {
    for (const deadline = Date.now() + 120_000; ; await wait(1)) {
      const now = await lessons();
      if (done(now)) return now;
      if (Date.now() > deadline) throw new Error(`A lesson did not go on within two minutes: ${now.map((l) => `${l.title} (${l.status})`).join("; ")}`);
      await ring();
    }
  };
  // The clock takes up what a dream has proposed.
  await ring();
  if ((await until((all) => !all.some((l) => l.status === "checking"))).some((l) => l.status === "testing")) {
    const said = await new Promise<string>((done) =>
      execFile(process.execPath, ["--env-file=../portal/.env.regression", "scripts/regression.ts", "--stand-in", "hasty", "--practice", "golden", "--count-tokens"], { cwd: join(STEP, "evals"), encoding: "utf8", windowsHide: true, maxBuffer: 50_000_000 }, (error, stdout, stderr) => done(error ? `FAILED ${stderr || stdout}` : stdout)));
    if (said.startsWith("FAILED")) throw new Error(`The regression runs stopped: ${said.slice(-1500)}`);
  }
  for (const lesson of (await until((all) => !all.some((l) => l.status === "testing"))).filter((l) => l.status === "waiting")) {
    const cookie = managers[COMPANIES.find((c) => orgOf(c) === lesson.layer)!] ?? (await owner());
    const page = await (await fetch(`${PORTAL}/lessons/${lesson.id}`, { headers: { cookie } })).text();
    const shown = /name="shown" value="([^"]+)"/.exec(page)?.[1];
    if (!shown) throw new Error(`The page of "${lesson.title}" has no form for an answer.`);
    const response = await fetch(`${PORTAL}/lessons/${lesson.id}/answer`, { method: "POST", redirect: "manual", headers: { cookie, origin: PORTAL }, body: new URLSearchParams({ shown, say: "approve", because: "" }) });
    if (response.status !== 303) throw new Error(`"${lesson.title}": the answer got HTTP ${response.status}.`);
  }
  return (await until((all) => !all.some((l) => ["waiting", "approved"].includes(l.status)))).map((l) => `"${l.title}", for ${l.layer}: ${l.status}. ${l.why}`);
}
