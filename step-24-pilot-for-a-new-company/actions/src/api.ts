import { z } from "zod";
import { strikesOf } from "../../shared/src/faults.ts";
import { accountingApi } from "./accounting.ts";
import { Between, billingBetween, Dispute, openDispute, openDisputes } from "./billing.ts";
import { caseOf, decisionsBetween, NewEvent, record } from "./cases.ts";
import { transact } from "./db.ts";
import { deliver } from "./dispatcher.ts";
import { NewDocument, recordDocument, suppliersOf } from "./documents.ts";
import { actionsOfRuns, answer, request as ask, statesOf, waitingFor } from "./lifecycle.ts";
import { mayAct } from "./people.ts";
import { policiesOf } from "./policy.ts";
import { closeTurns, openTurns, Turn } from "./turns.ts";
import { closedBetween, Found, openForReview, Opening, takeFinding } from "./reviews.ts";
import { Arrival, heldShare, Hold, recordHold, verdictsAfter } from "./service.ts";
import { CORRECTIONS, Wanted, type Deps } from "./types.ts";

// The action layer's API. Two callers, two keys: the agent host may only ask for an action, and the portal may also
// bring a signed-in manager's answer. So nothing that the worker can reach writes an approval.

export const problem = (status: number, error: string) => Response.json({ error }, { status });
const org_id = z.string().min(1).max(100);
const user_id = z.string().min(1).max(100);
const documents = z.array(z.string().min(1).max(40)).min(1).max(1000);
const Request_ = z.strictObject({ org_id, user_id, run: z.string().min(1).max(100), actions: z.array(Wanted).min(1).max(1000) });
const Answers = z.strictObject({ org_id, user_id, actions: z.array(z.uuid()).min(1).max(1000), answer: z.enum(["approve", "reject"]), because: z.string().max(300).default("") });
const Document = z.strictObject({ org_id, user_id, ...NewDocument.shape });
const Events = z.strictObject({ org_id, user_id, events: z.array(NewEvent).max(2000) });

export class BadRequest extends Error {}
async function bodyOf<S extends z.ZodType>(request: Request, schema: S): Promise<z.infer<S>> {
  const parsed = schema.safeParse(await request.json().catch(() => undefined));
  if (!parsed.success) throw new BadRequest(z.prettifyError(parsed.error));
  return parsed.data;
}

async function callerOf(request: Request, env: Env): Promise<"host" | "portal" | undefined> {
  const digest = (value: string) => crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  const given = await digest(request.headers.get("authorization") ?? "");
  for (const [caller, key] of [["host", env.HOST_ACTIONS_KEY], ["portal", env.PORTAL_ACTIONS_KEY]] as const)
    if (key.length >= 32 && crypto.subtle.timingSafeEqual(given, await digest(`Bearer ${key}`))) return caller;
  return undefined;
}

export const depsOf = (env: Env): Deps => ({ transact, mayAct: (actor, role) => mayAct(env.AUTH_DB, actor, role), strike: strikesOf(env.FAULTS) });

export async function route(request: Request, env: Env, ctx: Pick<ExecutionContext, "waitUntil">): Promise<Response> {
  const caller = await callerOf(request, env);
  if (!caller) return problem(401, "The key is missing or wrong.");
  const deps = depsOf(env);
  const path = `${request.method} ${new URL(request.url).pathname}`;
  const send = accountingApi(env.ACCOUNTING_URL, env.ACCOUNTING_KEY);
  // The clock delivers what this does not.
  const soon = (orgId: string) => ctx.waitUntil(deliver(deps, orgId, send).catch(() => {}));
  if (path === "POST /v1/requests") {
    const { org_id: orgId, user_id: userId, run, actions } = await bodyOf(request, Request_);
    const said = [];
    for (const wanted of actions) said.push(await ask(deps, { orgId, userId }, run, wanted));
    if (said.some((s) => s.status === "done")) soon(orgId);
    return Response.json({ actions: said });
  }
  if (caller !== "portal") return problem(403, "This key can only ask for an action.");
  switch (path) {
    case "POST /v1/answers": {
      const { org_id: orgId, user_id: userId, actions, answer: word, because } = await bodyOf(request, Answers);
      const said = [];
      for (const id of new Set(actions)) said.push(await answer(deps, { orgId, userId }, id, word === "approve", because));
      if (said.some((s) => s.status === "done")) soon(orgId);
      return Response.json({ actions: said });
    }
    case "POST /v1/waiting": {
      const { org_id: orgId } = await bodyOf(request, z.strictObject({ org_id }));
      return Response.json({ actions: await waitingFor(deps, orgId) });
    }
    case "POST /v1/states": {
      const { org_id: orgId, documents: wanted } = await bodyOf(request, z.strictObject({ org_id, documents }));
      return Response.json({ states: await statesOf(deps, orgId, wanted) });
    }
    // Which run has which case. Only the portal says it: the worker's key can't give itself a turn.
    case "POST /v1/turns": {
      const { org_id: orgId, run, turns } = await bodyOf(request, z.strictObject({ org_id, run: z.string().min(1).max(100), turns: z.array(Turn).min(1).max(1000) }));
      return Response.json({ documents: await transact({ orgId }, (q) => openTurns(q, run, turns)) });
    }
    case "POST /v1/turns/close": {
      const { org_id: orgId, run } = await bodyOf(request, z.strictObject({ org_id, run: z.string().min(1).max(100) }));
      await transact({ orgId }, (q) => closeTurns(q, run));
      return Response.json({ ok: true });
    }
    case "POST /v1/events": {
      const { org_id: orgId, user_id: userId, events } = await bodyOf(request, Events);
      await transact({ orgId, userId }, (q) => record(q, events.map((e) => ({ ...e, actor: userId }))));
      return Response.json({ ok: true });
    }
    // The reader's work arrives here, and only the portal can bring it: the worker has no way to write a record.
    case "POST /v1/documents": {
      const { org_id: orgId, user_id: userId, ...wanted } = await bodyOf(request, Document);
      return Response.json(await recordDocument(deps, { orgId, userId }, wanted));
    }
    case "POST /v1/suppliers": {
      const { org_id: orgId } = await bodyOf(request, z.strictObject({ org_id }));
      return Response.json({ suppliers: await suppliersOf(deps, orgId) });
    }
    case "POST /v1/case": {
      const { org_id: orgId, document } = await bodyOf(request, z.strictObject({ org_id, document: z.string().min(1).max(40) }));
      return Response.json({ events: await transact({ orgId }, (q) => caseOf(q, document)) });
    }
    // For the company's own dream. The worker's key can't ask for it.
    case "POST /v1/decisions": {
      const { org_id: orgId, since, until } = await bodyOf(request, z.strictObject({ org_id, since: z.iso.datetime(), until: z.iso.datetime() }));
      return Response.json({ decisions: await transact({ orgId }, (q) => decisionsBetween(q, since, until)) });
    }
    // The review desk of Stockroom: what was closed, one look at one case, and one finding. None of them approves anything.
    case "POST /v1/closed": {
      const { org_id: orgId, since, until } = await bodyOf(request, z.strictObject({ org_id, since: z.iso.datetime(), until: z.iso.datetime() }));
      return Response.json({ closed: await transact({ orgId }, (q) => closedBetween(q, since, until)) });
    }
    case "POST /v1/reviews/open": {
      const { org_id: orgId, user_id: userId, ...wanted } = await bodyOf(request, z.strictObject({ org_id, user_id, ...Opening.shape }));
      return Response.json(await openForReview(deps, { orgId, userId }, wanted));
    }
    case "POST /v1/reviews/finding": {
      const { org_id: orgId, user_id: userId, ...wanted } = await bodyOf(request, z.strictObject({ org_id, user_id, ...Found.shape }));
      return Response.json(await takeFinding(deps, { orgId, userId }, wanted));
    }
    // The service levels are measured from the case record, and Stockroom's hold on a company is written to it.
    case "POST /v1/service/verdicts": {
      const { org_id: orgId, arrivals } = await bodyOf(request, z.strictObject({ org_id, arrivals: z.array(Arrival).min(1).max(1000) }));
      return Response.json({ verdicts: await transact({ orgId }, (q) => verdictsAfter(q, arrivals)) });
    }
    case "POST /v1/service/held": {
      const { org_id: orgId } = await bodyOf(request, z.strictObject({ org_id }));
      return Response.json(await transact({ orgId }, heldShare));
    }
    case "POST /v1/service/hold": {
      const { org_id: orgId, user_id: userId, ...wanted } = await bodyOf(request, z.strictObject({ org_id, user_id, ...Hold.shape }));
      return Response.json({ cases: await recordHold(deps, { orgId, userId }, wanted) });
    }
    // What the company pays for, and what it says was not right. Only the daily job talks to Stripe.
    case "POST /v1/billing/summary": {
      const { org_id: orgId, ...between } = await bodyOf(request, z.strictObject({ org_id, ...Between.shape }));
      return Response.json(await transact({ orgId }, (q) => billingBetween(q, orgId, between)));
    }
    case "POST /v1/billing/dispute": {
      const { org_id: orgId, user_id: userId, ...wanted } = await bodyOf(request, z.strictObject({ org_id, user_id, ...Dispute.shape }));
      return Response.json({ disputed: (await openDispute(deps, { orgId, userId }, wanted)) ?? null });
    }
    case "POST /v1/billing/open": {
      const { org_id: orgId } = await bodyOf(request, z.strictObject({ org_id }));
      return Response.json({ disputes: await transact({ orgId }, (q) => openDisputes(q)) });
    }
    // The company's rules, for the check of a lesson before it is published. Nobody can write them here.
    case "POST /v1/policies": {
      const { org_id: orgId } = await bodyOf(request, z.strictObject({ org_id }));
      return Response.json({ policies: await transact({ orgId }, (q) => policiesOf(q)) });
    }
    case "POST /v1/runs": {
      const { org_id: orgId, runs } = await bodyOf(request, z.strictObject({ org_id, runs: z.array(z.string().min(1).max(100)).min(1).max(1000) }));
      return Response.json({ actions: await actionsOfRuns(deps, orgId, runs) });
    }
    // Takes earlier actions back. It only asks: a manager answers each one, as for any action.
    case "POST /v1/corrections": {
      const { org_id: orgId, user_id: userId, run, corrects } = await bodyOf(request, z.strictObject({ org_id, user_id, run: z.string().min(1).max(100), corrects: z.array(z.strictObject({ action: z.uuid(), kind: z.enum(["mark_ready_to_pay", "apply_supplier_credit"]) })).min(1).max(100) }));
      const said = [];
      for (const { action, kind } of corrects) said.push(await ask(deps, { orgId, userId }, run, { kind: CORRECTIONS[kind], corrects: action }));
      return Response.json({ actions: said });
    }
    default:
      return problem(404, "Not found.");
  }
}
