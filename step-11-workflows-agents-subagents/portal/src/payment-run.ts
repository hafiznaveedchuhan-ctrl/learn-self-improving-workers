import { exports, WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { z } from "zod";
import { mayAct, type Who } from "./auth.ts";
import { companyOf, personLeft } from "./companies.ts";
import { AGENT_LOOKS, ANSWER_DAYS } from "./config.ts";
import { SERVICE, type Actor } from "./db.ts";
import { HostError, matchByCode, recordApprovals, vaultWorks } from "./host.ts";
import { envelope, queueCheck } from "./queue.ts";
import { addPayment, answerPayment, endPayment, linesOf, linkAgentRun, matchesIn, propose, readPayment, saveOutcome, saveSorted, saveVerdicts, type PaymentRow, type StopReason } from "./payments.ts";
import { beginRun, isOpen, readRun, vaultOf } from "./runs.ts";

// The payment run: a fixed process around one agent session. The order of the steps, the match and the proposal are code.
// Only what code can't settle goes to the agent. Nothing here pays, and nothing is approved without a manager.

const Params = z.strictObject({ ...envelope, paymentRun: z.uuid() });
type Params = z.infer<typeof Params>;

const RETRY: WorkflowStepConfig = { retries: { limit: 5, delay: "10 seconds", backoff: "exponential" }, timeout: "5 minutes" };
/** A manager's yes is not dropped because a server is down for an hour. */
const RETRY_FOR_A_DAY: WorkflowStepConfig = { retries: { limit: 96, delay: "15 minutes", backoff: "constant" }, timeout: "5 minutes" };
const AGENT_DONE = "agent-finished";
const ANSWERED = "manager-answered";
const FAR = "Something went wrong on our side. Nothing was approved or paid. Start a new payment run.";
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
    const row = await step.do("find the run", RETRY, async () => (await readPayment(actor, id))?.user_id === actor.userId);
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
      const exceptions = await act("match by code", RETRY, async ({ vaultId }) => saveSorted(actor, id, await matchByCode(actor.orgId, vaultId)));

      if (exceptions.length > 0) {
        const run = await act("start the agent for the exceptions", RETRY, async ({ company, vaultId }) => {
          const started = await beginRun(actor, { company, vaultId, trigger: "payment run, exceptions", requestId: m.requestId, eventKey: agentKey(id), documents: exceptions });
          if (!started) throw new Error("The agent's session has no row.");
          await linkAgentRun(actor, id, started);
          return started;
        });
        // The queue's outer loop works with the session. This only waits for its word, and looks itself when none comes.
        for (let look = 1; look <= AGENT_LOOKS; look++) {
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
            return true;
          });
          if (ready) break;
        }
      }

      const status = await act("propose to the manager", RETRY, () => propose(actor, id));
      if (status !== "proposed") return status;

      await step.waitForEvent("wait for the manager", { type: ANSWERED, timeout: `${ANSWER_DAYS} days` }).catch(() => undefined);
      return await act("write what the manager approved", RETRY_FOR_A_DAY, async ({ vaultId }) => {
        if (await endPayment(actor, id, "not_answered", `No manager answered within ${ANSWER_DAYS} days.`, ["proposed"])) return "not answered";
        const now = await readPayment(actor, id);
        if (now?.status !== "answered" || !now.answered_by) return now?.status ?? "gone";
        // The person who said yes must still be a manager here when it is written.
        if (!(await mayAct(this.env, { orgId: actor.orgId, userId: now.answered_by }, "manager"))) {
          await endPayment(actor, id, "access_ended", "The manager who answered no longer has that right, so nothing was approved.");
          return "ended";
        }
        const approved = (await linesOf(actor, id)).filter((l) => l.answer === "approved" && l.outcome === null).map((l) => l.document);
        await saveOutcome(actor, id, approved.length > 0 ? await recordApprovals(actor.orgId, vaultId, instanceOf(id), approved) : { recorded: [], refused: [] });
        return "finished";
      });
    } catch (error) {
      if (error instanceof Halt) return `stopped: ${error.message}`;
      await step.do("write down that it failed", RETRY, async () => void (await endPayment(actor, id, "failed", FAR)));
      return "failed";
    }
  }
}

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
export async function startPaymentFor(actor: Actor, event: { trigger: string; requestId: string; eventKey: string }): Promise<string> {
  const run = await addPayment(actor, event);
  if (run.status === "working") await launch(actor, run);
  return run.id;
}

/** From the portal, for the signed-in person and with their own vault. The caller gives nothing else. */
export async function startPayment(who: Who): Promise<{ payment: string } | { signInFirst: true }> {
  const vault = await vaultOf(who);
  if (!vault || !(await vaultWorks(who, vault.vault_id))) return { signInFirst: true };
  const add = () => addPayment(who, { trigger: "portal, by hand", requestId: crypto.randomUUID() });
  let run = await add();
  // A run whose Workflow has died must not block a new one.
  if (!(await look(who, run))) run = await add();
  await launch(who, run);
  return { payment: run.id };
}

const DEAD = ["errored", "terminated", "complete"];
/** False when the Workflow of an open row is dead. The row then says that it failed. */
async function look(actor: Actor, run: PaymentRow): Promise<boolean> {
  const instance = await exports.PaymentRun.get(instanceOf(run.id)).catch(() => undefined);
  if (!instance || !DEAD.includes((await instance.status()).status)) return true;
  return !(await endPayment(actor, run.id, "failed", FAR, ["working", "answered"]));
}

/** The clock's look at a run that has been open for a while: it starts what never started, and repeats a word that was lost. */
export async function lookAfter(actor: Actor, run: PaymentRow): Promise<void> {
  if (!(await look(actor, run))) return;
  if (run.status === "working") await launch(actor, run);
  if (run.status === "answered") await tell(run.id, ANSWERED);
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

export async function answerPaymentRun(who: Who, id: string, takenOut: string[] | "all", because: string) {
  const result = await answerPayment(who, id, takenOut, because);
  if (result === "answered") await tell(id, ANSWERED);
  return result;
}
