import { z } from "zod";
import { defineTool, type WorkerTool } from "./tools.ts";

// The worker's side of the action layer, and the only file here that knows its address and its key. The key can only ask.
// Policy, approvals and the write itself are on the other side, so nothing that the model says here can skip them.

export const PAY = "mark_ready_to_pay";
export const CREDIT = "apply_supplier_credit";
export const ACTION_TOOLS = [PAY, CREDIT] as const;

const document = z.string().min(1).max(40);
const reason = z.string().min(1).max(600);
export const PayInput = z.strictObject({
  invoice_id: document.describe("The document number, such as KF-501."),
  reason: reason.describe("One sentence for the manager: why it is a full match, with the figures."),
});
export const CreditInput = z.strictObject({
  credit_id: document.describe("The number of the credit, the return slip or the adjustment."),
  invoice_id: document.describe("The number of the invoice that it reduces."),
  reason: reason.describe("One sentence for the manager: what came back or was corrected, with the figures."),
});
/** One action, as the action layer wants it. No amount, no company and no person: it reads the first itself, and the host adds the others. */
export type Wanted = ({ kind: typeof PAY } & z.infer<typeof PayInput>) | ({ kind: typeof CREDIT } & z.infer<typeof CreditInput>);

const Said = z.object({ document: z.string(), status: z.enum(["waiting", "rejected", "refused", "done", "confirmed"]), why: z.string() });
export type Said = z.infer<typeof Said>;
export interface Actions {
  /** Asks for each one, and answers in the same order. The same action asked for again is the same action. */
  ask(wanted: Wanted[]): Promise<Said[]>;
}

/** Requests in one call. Each is a few transactions over there. */
const AT_ONCE = 50;

/** The action layer for one session. The company and the person are the vault's, never the model's. */
export function actionLayer({ ACTIONS_URL, HOST_ACTIONS_KEY }: { ACTIONS_URL: string; HOST_ACTIONS_KEY: string }, who: { orgId: string; userId: string }, run: string): Actions {
  const send = async (actions: Wanted[]): Promise<Said[]> => {
    const response = await fetch(`${ACTIONS_URL}/v1/requests`, {
      method: "POST",
      headers: { authorization: `Bearer ${HOST_ACTIONS_KEY}`, "content-type": "application/json" },
      body: JSON.stringify({ org_id: who.orgId, user_id: who.userId, run, actions }),
      redirect: "manual",
      signal: AbortSignal.timeout(120_000),
    }).catch(() => undefined);
    const reply = response?.ok ? z.object({ actions: z.array(Said).length(actions.length) }).safeParse(await response.json().catch(() => undefined)) : undefined;
    if (!reply?.success) throw new Error(`The action layer did not answer${response ? ` (HTTP ${response.status})` : ""}. Asking again is safe: nothing is done twice.`);
    return reply.data.actions;
  };
  return {
    ask: async (wanted) => {
      const said: Said[] = [];
      for (let i = 0; i < wanted.length; i += AT_ONCE) said.push(...(await send(wanted.slice(i, i + AT_ONCE))));
      return said;
    },
  };
}

const WAITING = "A manager answers later. Do not wait for it, and do not ask again.";
/** The two governed actions as tools. Each one answers at once. */
export function actionTools(actions: Actions): WorkerTool[] {
  const ask = async (wanted: Wanted) => {
    const [said] = await actions.ask([wanted]);
    const { document, status, why } = said!;
    if (status === "refused") throw new Error(`The action layer refused ${document}: ${why}.`);
    if (status === "rejected") throw new Error(`A manager has already said no to ${document}${why && `: ${why}`}.`);
    return { document, status, ...(status === "waiting" && { note: WAITING }) };
  };
  return [
    defineTool(PAY, "Ask to mark one invoice as ready to pay. Only a full three-way match is accepted: the action layer reads the records and the company's policy itself, and a manager answers when the policy says so. Ask for all the matches together, in one turn.", PayInput, (input) => ask({ kind: PAY, ...input })),
    defineTool(CREDIT, "Ask to apply one open supplier credit, return slip or adjustment to the invoice that it reduces. Both must be from the same supplier and name the same purchase order. A manager always answers. Do not use it when you are not sure which invoice it belongs to.", CreditInput, (input) => ask({ kind: CREDIT, ...input })),
  ];
}
