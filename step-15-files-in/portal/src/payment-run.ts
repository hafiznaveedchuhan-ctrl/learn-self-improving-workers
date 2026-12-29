import { exports, WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { z } from "zod";
import { askToPay, decided, received, reportEvents, type NewEvent } from "./actions.ts";
import { mayAct, type Who } from "./auth.ts";
import { companyOf, personLeft } from "./companies.ts";
import { AGENT_LOOKS } from "./config.ts";
import { SERVICE, type Actor } from "./db.ts";
import { filesToRead } from "./files.ts";
import { HostError, matchByCode, vaultWorks } from "./host.ts";
import { readStored, settleFile } from "./intake.ts";
import { envelope, queueCheck } from "./queue.ts";
import { addPayment, endPayment, linesOf, linkAgentRun, matchesIn, readPayment, saveAsked, saveSorted, saveVerdicts, type PaymentLine, type PaymentRow, type StopReason } from "./payments.ts";
import { beginRun, isOpen, readRun, vaultOf } from "./runs.ts";

// The payment run: a fixed process around one agent session. The order of the steps and the match are code.
// Only what code can't settle goes to the agent. In the end the action layer is asked for each match, and the run is over:
// policy, the manager's answer and the write are the action layer's, however many days they take.

const Params = z.strictObject({ ...envelope, paymentRun: z.uuid() });
type Params = z.infer<typeof Params>;

const RETRY: WorkflowStepConfig = { retries: { limit: 5, delay: "10 seconds", backoff: "exponential" }, timeout: "5 minutes" };
const AGENT_DONE = "agent-finished";
const FAR = "Something went wrong on our side. What was already asked for is on the Approvals page. Start a new payment run.";
const ACCESS_ENDED = "The person this work ran for no longer has access to the company, or the worker's own access was ended.";

/** What a step may hand on. The Workflow keeps it as JSON. */
type Kept = string | string[] | boolean;
/** The run has ended inside a step, and its row says why. */
class Halt extends Error {}
interface Allowed {
  company: string;
  vaultId: string;
}

export class PaymentRun extends WorkflowEntrypoint<Env, Params> {
  override async run(event: Readonly<WorkflowEvent<Params>>, step: WorkflowStep): Promise<string> {
    const m = Params.parse(event.payload);
    const actor: Actor = { orgId: m.orgId, userId: m.userId };
    const id = m.paymentRun;
    // The parameters are only a claim. The row must be this actor's, in this company's own table.
    const row = await step.do("find the run", RETRY, async () => {
      const found = await readPayment(actor, id);
      return found?.user_id === actor.userId ? { trigger: found.trigger } : null;
    });
    if (!row) return "refused: no such payment run";

    /** One step. Hours can pass between two of them, so the right to act is asked again before each one writes. */
    const act = async <T extends Kept>(name: string, config: WorkflowStepConfig, work: (allowed: Allowed) => Promise<T>): Promise<T> => {
      const done = await step.do(name, config, async (): Promise<{ value: Kept } | { halted: StopReason }> => {
        const halt = async (reason: StopReason, why: string) => {
          await endPayment(actor, id, reason, why);
          return { halted: reason };
        };
        const company = await mayAct(this.env, actor);
        if (!company) {
          // The next morning runs as the worker itself again.
          if (actor.userId !== SERVICE) await personLeft(actor);
          return halt("access_ended", ACCESS_ENDED);
        }
        const vaultId = actor.userId === SERVICE ? (await companyOf(actor))?.service_vault : (await vaultOf(actor))?.vault_id;
        try {
          if (!vaultId || !(await vaultWorks(actor, vaultId))) return await halt("sign_in_ended", "The stored sign-in has ended.");
          return { value: await work({ company, vaultId }) };
        } catch (error) {
          if (!(error instanceof HostError)) throw error;
          if (error.status === 424) return halt("sign_in_ended", "The stored sign-in has ended.");
          // The host refuses this for good. Asking again changes nothing.
          if (error.status < 500 && error.status !== 429) throw new NonRetryableError(error.message);
          throw error;
        }
      });
      if ("halted" in done) throw new Halt(done.halted);
      return done.value as T;
    };

    try {
      // First the files that wait. One that fails waits for the next run, and never holds up the invoices that are in the records.
      for (const file of await act("find the files", RETRY, () => filesToRead(actor))) {
        try {
          await act(`read the file ${file}`, RETRY, async ({ company }) => (await readStored(actor, file, id, company), true));
          await act(`put the file ${file} in the records`, RETRY, async () => (await settleFile(actor, file, id), true));
        } catch (error) {
          if (error instanceof Halt) throw error;
          console.error(JSON.stringify({ payment_run: id, file, error: error instanceof Error ? error.name : "unknown" }));
        }
      }

      const exceptions = await act("match by code", RETRY, async ({ vaultId }) => {
        const rest = await saveSorted(actor, id, await matchByCode(actor.orgId, vaultId));
        // What the first try wrote down is the record, also when this is the second one.
        const lines = await linesOf(actor, id);
        await reportEvents(actor, [...lines.map((l) => received(l.document, id, row.trigger)), ...settled(id, lines)]);
        return rest;
      });

      if (exceptions.length > 0) {
        const run = await act("start the agent for the exceptions", RETRY, async ({ company, vaultId }) => {
          const started = await beginRun(actor, { company, vaultId, trigger: "payment run, exceptions", requestId: m.requestId, eventKey: agentKey(id), documents: exceptions });
          if (!started) throw new Error("The agent's session has no row.");
          // Without a session there is nothing to wait for: the code's matches go on, and the rest is a person's.
          const now = await readRun(actor, started);
          const stopped = now?.stop_reason === "budget_reached" || now?.stop_reason === "not_started";
          await linkAgentRun(actor, id, started, stopped ? `The agent did not start. ${now.answer}` : "");
          return stopped ? "" : started;
        });
        // The queue's outer loop works with the session. This only waits for its word, and looks itself when none comes.
        for (let look = 1; run && look <= AGENT_LOOKS; look++) {
          await step.waitForEvent(`wait for the agent ${look}`, { type: AGENT_DONE, timeout: "5 minutes" }).catch(() => undefined);
          const ready = await act(`write the agent's verdicts ${look}`, RETRY, async ({ vaultId }) => {
            const now = await readRun(actor, run);
            if (!now) return true;
            if (isOpen(now)) {
              if (look < AGENT_LOOKS) await queueCheck(actor, { id: run, requestId: m.requestId, caseId: agentKey(id) });
              return false;
            }
            const claimed = matchesIn(now);
            await saveVerdicts(actor, id, now, claimed.length > 0 ? await matchByCode(actor.orgId, vaultId, claimed) : { matches: [], exceptions: [] });
            await reportEvents(actor, settled(id, await linesOf(actor, id)));
            return true;
          });
          if (ready) break;
        }
      }

      return await act("ask the action layer", RETRY, async () => {
        const lines = await linesOf(actor, id);
        const matches = lines.flatMap((l) => (l.result?.decision === "match" ? [{ document: l.document }] : []));
        const open = lines.filter((l) => l.result === null);
        await reportEvents(actor, open.map((l): NewEvent => ({ document: l.document, step: "held", run: id, detail: { by: "code", message: l.why, verdict: "none" }, key: `held:${id}:${l.document}` })));
        await saveAsked(actor, id, await askToPay(actor, id, matches));
        return "finished";
      });
    } catch (error) {
      if (error instanceof Halt) return `stopped: ${error.message}`;
      await step.do("write down that it failed", RETRY, async () => void (await endPayment(actor, id, "failed", FAR)));
      return "failed";
    }
  }
}

const settled = (id: string, lines: PaymentLine[]) => lines.flatMap((l) => (l.result && l.settled_by ? [decided(id, l.result, l.settled_by)] : []));
const agentKey = (id: string) => `payment:${id}`;
const instanceOf = (id: string) => `payment-${id}`;
const isHere = (error: unknown) => error instanceof Error && error.message.includes("already_exists");

/** Starts the Workflow of this row. The same row never gets a second one. */
async function launch(actor: Actor, run: PaymentRow): Promise<void> {
  const params: Params = { orgId: actor.orgId, userId: actor.userId, requestId: run.request_id, caseId: run.event_key ?? run.id, paymentRun: run.id };
  await exports.PaymentRun.create({ id: instanceOf(run.id), params }).catch((error: unknown) => {
    if (!isHere(error)) throw error;
  });
}

/** From an event of the inbox. A second delivery finds the row, and starts nothing new. */
export async function startPaymentFor(actor: Actor, event: { trigger: string; requestId: string; eventKey: string }): Promise<PaymentRow> {
  const run = await addPayment(actor, event);
  if (run.status === "working") await launch(actor, run);
  return run;
}

/** From the portal, for the signed-in person and with their own vault. The caller gives nothing else. */
export async function startPayment(who: Who): Promise<{ payment: string } | { signInFirst: true }> {
  const vault = await vaultOf(who);
  if (!vault || !(await vaultWorks(who, vault.vault_id))) return { signInFirst: true };
  const add = () => addPayment(who, { trigger: "portal, by hand", requestId: crypto.randomUUID() });
  let run = await add();
  // A run whose Workflow has died must not block a new one.
  if (!(await look(who, run))) run = await add();
  if (run.status === "working") await launch(who, run);
  return { payment: run.id };
}

const DEAD = ["errored", "terminated", "complete"];
/** False when the Workflow of an open row is dead. The row then says that it failed. */
async function look(actor: Actor, run: PaymentRow): Promise<boolean> {
  const instance = await exports.PaymentRun.get(instanceOf(run.id)).catch(() => undefined);
  if (!instance || !DEAD.includes((await instance.status()).status)) return true;
  return !(await endPayment(actor, run.id, "failed", FAR));
}

/** The clock's look at a run that has been open for a while: it starts what never started. */
export async function lookAfter(actor: Actor, run: PaymentRow): Promise<void> {
  if (!(await look(actor, run))) return;
  await launch(actor, run);
}

async function tell(id: string, type: string): Promise<void> {
  try {
    await (await exports.PaymentRun.get(instanceOf(id))).sendEvent({ type, payload: {} });
  } catch (error) {
    // The Workflow looks for itself too, and the clock comes back to it.
    console.log(JSON.stringify({ payment_run: id, not_told: type, error: error instanceof Error ? error.name : "unknown" }));
  }
}

/** The outer loop is done with a run. If it was the agent's part of a payment run, that one goes on. */
export async function agentFinished(run: { event_key: string | null }): Promise<void> {
  if (run.event_key?.startsWith("payment:")) await tell(run.event_key.slice("payment:".length), AGENT_DONE);
}
