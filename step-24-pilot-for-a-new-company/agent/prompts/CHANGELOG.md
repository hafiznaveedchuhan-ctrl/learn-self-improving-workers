# Changelog of the worker's instructions

Newest first. Each entry names the text by its hash, so `npm run apply` refuses a text that is not described here. A change ships only when `npm run eval:compare` (in `evals/`) shows that something got better and nothing got worse. Write its numbers here, and also a change that I dropped, with the reason.

## v5, 2026-12-29, sha256:8aea69700610

- New: `flag_gap`, for knowledge that no source gave and for a memory page that is wrong. It changes nothing, and the clerk is still asked.
- The memory itself is not in this text. `agent/src/memory.ts` puts it after the instructions, below the order of the sources, and the text of version 1 is in `shared/src/first-memory.ts`.
- The match rule is unchanged.
- **Not measured yet.** No real model has run on this version, so there are no numbers.

## v4, 2026-12-29, sha256:4bd6f3c51d09

- The line about supplier text names the marked block now, `supplier_text`, says what may be in it, and says what to do when it asks for something.
- New: no link, address, account number or sentence of the supplier in a message. Code refuses such a triage (`agent/src/person-text.ts`).
- The exceptions, the investigator and the month-end steps share these lines, so their own texts did not change.
- **Not measured yet.** No real model has run on this version, so there are no numbers.

## v3, 2026-12-29, sha256:4acfd810d0bc

- `propose_ready_to_pay` is gone. The worker asks the action layer with `mark_ready_to_pay`, and does not wait for the answer.
- New: `apply_supplier_credit`, for a credit that belongs to exactly one open invoice of the same order.
- The match rule is unchanged.
- **Not measured yet.** No real model has run on this version, so there are no numbers.

## v2, 2026-12-28, sha256:8adef9c94d80

- The connector's list gives short summaries now, in pages. So the steps say: read every document in full with `get_invoice`, together with its order and its receipt.
- A duplicate shows in `same_order` of `get_invoice`. The worker no longer has to compare every document with every other one.
- The steps are inside `<how_to_work>`, because a month-end job replaces them with `month-end.md`. The match rule is unchanged.
- **Not measured yet.** No real model has run on this version, so there are no numbers.

## v1, 2026-12-28, sha256:79a35ed8f45a

- The match rule and its ten reason codes are step 8's, word for word where possible.
- The form of the answer is gone from the text. It is now the schema of `submit_triage`, in `shared/src/triage-result.ts`.
- New: hand over with `submit_triage`, and copy every line that was compared, because code checks each one.
- **Not measured yet.** No real model has run on this version, so there are no numbers.
