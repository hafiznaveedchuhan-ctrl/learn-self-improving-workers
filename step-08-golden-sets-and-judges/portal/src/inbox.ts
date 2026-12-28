import { mayAct } from "./auth.ts";
import { companyOf, personLeft } from "./companies.ts";
import { forActor, SERVICE } from "./db.ts";
import { vaultWorks } from "./host.ts";
import { Message, queueCheck } from "./queue.ts";
import { advance, beginRun, isOpen, readRun, recordStopped, vaultOf } from "./runs.ts";

type Of<K extends Message["kind"]> = Extract<Message, { kind: K }>;
/** 150 looks of 10 seconds each. After that the clock goes on looking, every 15 minutes. */
const MOST_CHECKS = 150;

const log = (message: Partial<Message> | undefined, what: string) =>
  console.log(JSON.stringify({ inbox: what, kind: message?.kind, tenant: message?.orgId, request_id: message?.requestId, case: message?.caseId }));

/** A message is only a claim. The event must be in the company's own table, for the same actor. */
const eventOf = async (m: Of<"start">) =>
  (await forActor(m, (q) => q<{ trigger: string; run_as: string }>("SELECT trigger,run_as FROM inbox_events WHERE org_id=$1 AND event_key=$2 AND run_as=$3", [m.orgId, m.caseId, m.userId])))[0];

async function start(env: Env, m: Of<"start">): Promise<void> {
  const event = await eventOf(m);
  if (!event) return log(m, "refused: no such event");
  const run = { trigger: event.trigger, eventKey: m.caseId, requestId: m.requestId };
  // Hours can pass between an event and its run, so the right to act is asked now.
  const company = await mayAct(env, m);
  if (!company) {
    await recordStopped(m, run, "access_ended", "The person this work ran for no longer has access to the company, or the worker's own access was ended.");
    // The next morning runs as the worker itself again.
    if (m.userId !== SERVICE) await personLeft(m);
    return log(m, "stopped: access has ended");
  }
  const vaultId = m.userId === SERVICE ? (await companyOf(m))?.service_vault : (await vaultOf(m))?.vault_id;
  if (!vaultId || !(await vaultWorks(m, vaultId))) {
    await recordStopped(m, run, "sign_in_ended", "The stored sign-in has ended.");
    return log(m, "stopped: the stored sign-in has ended");
  }
  await beginRun(m, { ...run, company, vaultId });
  log(m, "started");
}

async function check(env: Env, m: Of<"check">): Promise<void> {
  const run = await readRun(m, m.runId);
  if (!run) return log(m, "refused: no such run");
  if (!isOpen(run) || run.status === "waiting") return;
  // Somebody who has left gets no more rounds. The connector refuses their token too.
  const { run: now } = await advance(m, run, (await mayAct(env, m)) ? {} : { rounds: 0 });
  if ((now.status === "running" || now.status === "starting") && m.tries < MOST_CHECKS) return queueCheck(m, { id: run.id, requestId: m.requestId, caseId: m.caseId }, m.tries + 1);
  log(m, `run is ${now.status}, ${now.attempts.length} attempts, accepted: ${now.accepted}`);
}

/** After the last try: nobody waits for a run that will never come. */
async function dead(m: Message): Promise<void> {
  log(m, "gave up");
  if (m.kind !== "start") return; // The clock looks at open runs again.
  const event = await eventOf(m);
  if (event) await recordStopped(m, { trigger: event.trigger, eventKey: m.caseId, requestId: m.requestId }, "not_started", "The run could not be started after several tries.");
}

/** Each message is answered for itself, so one that fails does not repeat the others. */
export async function onMessages(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  for (const message of batch.messages) {
    const parsed = Message.safeParse(message.body);
    if (!parsed.success) {
      log(undefined, "refused: not a message of ours");
      message.ack();
      continue;
    }
    try {
      if (batch.queue.endsWith("-dlq")) await dead(parsed.data);
      else if (parsed.data.kind === "start") await start(env, parsed.data);
      else await check(env, parsed.data);
      message.ack();
    } catch (error) {
      log(parsed.data, `failed, try ${message.attempts}: ${error instanceof Error ? error.name : "unknown"}`);
      message.retry();
    }
  }
}
