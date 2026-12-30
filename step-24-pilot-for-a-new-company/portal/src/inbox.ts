import { mayAct } from "./auth.ts";
import { giveBack, takeCase, whenFree } from "./case-lease.ts";
import { forActor, SERVICE } from "./db.ts";
import { dreamNotStarted, isDream, runDream } from "./dreams.ts";
import { OnHold } from "./holds.ts";
import { agentFinished, startPaymentFor } from "./payment-run.ts";
import { addPayment, endPayment, runIdOf } from "./payments.ts";
import { pauseOf } from "./pauses.ts";
import { takeUp } from "./promotions.ts";
import { holdEvent, Message, queueCheck } from "./queue.ts";
import { advance, isOpen, readRun } from "./runs.ts";

type Message_ = MessageBatch<unknown>["messages"][number];
type Of<K extends Message["kind"]> = Extract<Message, { kind: K }>;
/** 150 looks of 10 seconds each. After that the clock goes on looking, every 15 minutes. */
const MOST_CHECKS = 150;

const log = (message: Partial<Message> | undefined, what: string) =>
  console.log(JSON.stringify({ inbox: what, kind: message?.kind, tenant: message?.orgId, request_id: message?.requestId, case: message?.caseId }));

/** A message is only a claim. The event must be in the company's own table, for the same actor. */
const eventOf = async (m: Of<"start">) =>
  (await forActor(m, (q) => q<{ trigger: string; run_as: string; invoice: string | null }>("SELECT trigger,run_as,invoice FROM inbox_events WHERE org_id=$1 AND event_key=$2 AND run_as=$3", [m.orgId, m.caseId, m.userId])))[0];

/** The weekly event, or the one after a rollback. It waits for no pause: a dream reads finished sessions, and not the company's records. */
async function startDream(env: Env, m: Of<"start">): Promise<void> {
  const event = await eventOf(m);
  if (!event || m.userId !== SERVICE) return log(m, "refused: no such event");
  const company = await mayAct(env, m);
  if (!company) return log(m, "refused: the worker's access was ended");
  log(m, `dream: ${(await runDream(m.orgId, company, { eventKey: m.caseId, trigger: event.trigger })) ?? "begun already"}`);
  // Also when the dream had ended before: this message may be here again because taking up its candidates failed.
  await takeUp(m.orgId, m.caseId);
}

/** A follow-up and an answer are about one document. A morning and a new invoice look at every open one. */
const isAlone = (key: string) => key.startsWith("followup:") || key.startsWith("answer:");

/** Every other event starts a payment run: a morning, and a new invoice. The Workflow asks for the right to act before each step. */
async function start(m: Of<"start">): Promise<void> {
  const event = await eventOf(m);
  if (!event) return log(m, "refused: no such event");
  if (await pauseOf(m)) {
    await holdEvent(m, m.caseId);
    return log(m, "held: the company is paused after a fault");
  }
  // Two events about one invoice never have two runs at work on it. The second one waits for the first run's end.
  if (event.invoice && !(await takeCase(m, await runIdOf(m.orgId, m.caseId), event.invoice))) {
    await holdEvent(m, m.caseId);
    await whenFree(m, event.invoice, { key: m.caseId, requestId: m.requestId });
    return log(m, "held: another run is at work on this case");
  }
  const run = await startPaymentFor(m, { trigger: event.trigger, eventKey: m.caseId, requestId: m.requestId, invoice: event.invoice, alone: isAlone(m.caseId) }).catch(async (error: unknown) => {
    // Nobody keeps a case while the company is on hold.
    if (error instanceof OnHold && event.invoice) await giveBack(m, await runIdOf(m.orgId, m.caseId), [event.invoice]);
    throw error;
  });
  log(m, run.stop_reason === "budget_reached" ? "not started: the budget is reached" : "started");
}

async function check(env: Env, m: Of<"check">): Promise<void> {
  const run = await readRun(m, m.runId);
  if (!run) return log(m, "refused: no such run");
  if (run.status === "waiting") return;
  // Somebody who opened the run's page may have seen its end first.
  if (!isOpen(run)) return agentFinished(run);
  // Somebody who has left gets no more rounds. The connector refuses their token too.
  const { run: now } = await advance(m, run, (await mayAct(env, m)) ? {} : { rounds: 0 });
  if ((now.status === "running" || now.status === "starting") && m.tries < MOST_CHECKS) return queueCheck(m, { id: run.id, requestId: m.requestId, caseId: m.caseId }, m.tries + 1);
  log(m, `run is ${now.status}, ${now.attempts.length} attempts, accepted: ${now.accepted}`);
  if (!isOpen(now)) await agentFinished(now);
}

/** After the last try: nobody waits for a run that will never come. */
async function dead(m: Message): Promise<void> {
  log(m, "gave up");
  if (m.kind !== "start") return; // The clock looks at open runs again.
  const event = await eventOf(m);
  if (!event) return;
  if (isDream(m.caseId)) return dreamNotStarted(m.orgId, { eventKey: m.caseId, trigger: event.trigger });
  const run = await addPayment(m, { trigger: event.trigger, eventKey: m.caseId, requestId: m.requestId, invoice: event.invoice, alone: isAlone(m.caseId) });
  await endPayment(m, run.id, "not_started", "The run could not be started after several tries.");
  await giveBack(m, run.id, run.cases);
}

/** Each message is answered for itself, so one that fails does not repeat the others. */
export async function onMessages(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  const one = async (message: Message_): Promise<void> => {
    const parsed = Message.safeParse(message.body);
    if (!parsed.success) {
      log(undefined, "refused: not a message of ours");
      return message.ack();
    }
    try {
      if (batch.queue.endsWith("-dlq")) await dead(parsed.data);
      else if (parsed.data.kind === "start") await (isDream(parsed.data.caseId) ? startDream(env, parsed.data) : start(parsed.data));
      else await check(env, parsed.data);
      message.ack();
    } catch (error) {
      // Stockroom has stopped this company. The event stays in its inbox, and is queued again when the hold ends.
      if (error instanceof OnHold && parsed.data.kind === "start") {
        await holdEvent(parsed.data, parsed.data.caseId);
        log(parsed.data, "held: Stockroom has stopped the company");
        return message.ack();
      }
      log(parsed.data, `failed, try ${message.attempts}: ${error instanceof Error ? error.name : "unknown"}`);
      message.retry();
    }
  };
  // A dream takes minutes, so dreams come last, and side by side: nobody's invoice waits for one, and a batch has 15 minutes.
  const dreams = batch.messages.filter((m) => isDream(String((m.body as Partial<Message> | null)?.caseId)));
  for (const message of batch.messages) if (!dreams.includes(message)) await one(message);
  await Promise.all(dreams.map(one));
}
