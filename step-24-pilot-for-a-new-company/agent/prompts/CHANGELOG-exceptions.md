# Changelog of the exceptions steps

Newest first. `exceptions.md` takes the place of `<how_to_work>` in `instructions.md` when a payment run gives a session the documents that code could not settle. The same rules hold as for the instructions: each entry names the text by its hash, and `npm run eval:shapes` (in `evals/`) gives the numbers.

## v4, 2026-12-30, sha256:f5a37fbbf58d

- New: `set_follow_up`, for a document that only needs time.
- New: `<staff_answers>`, what the company's staff told the worker. It is a fact and no permission.
- **Not measured yet.** No real model has run on this version, so there are no numbers.

## v3, 2026-12-29, sha256:6e4ecd6c1860

- New: `flag_gap`, in the words of the instructions.
- **Not measured yet.** No real model has run on this version, so there are no numbers.

## v2, 2026-12-29, sha256:ed40d99515cd

- New: the session may ask for a supplier credit with `apply_supplier_credit`. It still asks for no payment.
- **Not measured yet.** No real model has run on this version, so there are no numbers.

## v1, 2026-12-29, sha256:cf32503f5d4e

- The session gets its documents by number. It lists nothing and proposes nothing.
- The subagent is not named here. Its tool describes itself, so that taking it out needs no change of this text.
- **Not measured yet.** No real model has run on this version, so there are no numbers.
