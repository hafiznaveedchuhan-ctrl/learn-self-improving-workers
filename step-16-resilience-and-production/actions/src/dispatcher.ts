import { PurposelyDead } from "../../shared/src/faults.ts";
import { OUTBOX } from "../../shared/src/on-fault.ts";
import type { Send } from "./accounting.ts";
import { alone } from "./alone.ts";
import { record } from "./cases.ts";
import type { Deps } from "./types.ts";

// Delivers the outbox. A row is claimed, sent with its key, and then confirmed. When this process dies after the send,
// the row is sent again with the same key, and the accounting system knows it.

/** Sends what one company's outbox holds. A row that fails waits longer after each try, and is never dropped. */
export async function deliver(deps: Deps, orgId: string, send: Send): Promise<number> {
  let sent = 0;
  for (;;) {
    const [row] = await deps.transact({ orgId }, (q) =>
      q<{ action: string; payload: { kind: string; document: string }; attempts: number }>(
        `UPDATE outbox SET attempts=attempts+1,next_at=now()+make_interval(secs=>$1)
         WHERE action=(SELECT action FROM outbox WHERE confirmed_at IS NULL AND next_at<=now() ORDER BY next_at LIMIT 1 FOR UPDATE SKIP LOCKED) AND confirmed_at IS NULL
         RETURNING action,payload,attempts`,
        [OUTBOX.claimSeconds],
      ),
    );
    if (!row) return sent;
    const { action, payload, attempts } = row;
    let confirmation: string;
    try {
      confirmation = await send(action, orgId, payload);
    } catch (error) {
      const wait = Math.min(2 ** attempts, OUTBOX.longestWaitMinutes);
      await deps.transact({ orgId }, (q) => q("UPDATE outbox SET last_error=$2,next_at=now()+make_interval(mins=>$3) WHERE action=$1 AND confirmed_at IS NULL", [action, (error instanceof Error ? error.message : "unknown").slice(0, 200), wait]));
      continue;
    }
    // The most dangerous moment: accounting has booked it, and nobody here knows. No code around this may take it for a failed send.
    if (await deps.strike?.("dispatcher_crash", orgId, payload.document)) throw new PurposelyDead(`The dispatcher died after it sent ${payload.document}`);
    await deps.transact({ orgId }, async (q) => {
      const [first] = await q("UPDATE outbox SET confirmed_at=now(),confirmation=$2,last_error='' WHERE action=$1 AND confirmed_at IS NULL RETURNING action", [action, confirmation]);
      if (!first) return;
      await q("UPDATE actions SET status='confirmed' WHERE id=$1 AND status='done'", [action]);
      await record(q, [{ document: payload.document, step: "confirmed", actor: "accounting system", detail: { action: payload.kind, confirmation }, key: `confirmed:${action}` }]);
    });
    sent += 1;
  }
}

export async function deliverAll(deps: Deps, send: Send): Promise<void> {
  const companies = await deps.transact({ scope: "clock" }, (q) => q<{ org_id: string }>("SELECT DISTINCT org_id FROM outbox WHERE confirmed_at IS NULL AND next_at<=now()"));
  for (const { org_id } of companies) await alone("deliver", org_id, () => deliver(deps, org_id, send));
}
