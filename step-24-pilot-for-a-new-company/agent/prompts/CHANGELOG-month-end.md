# Changelog of the month-end steps

Newest first. `month-end.md` takes the place of `<how_to_work>` in `instructions.md` when a session has a job. The same rules hold as for the instructions: each entry names the text by its hash, and `npm run eval:long` (in `evals/`) gives the numbers.

## v3, 2026-12-29, sha256:03429a4412a1

- New: `flag_gap`, in the words of the instructions.
- **Not measured yet.** No real model has run on this version, so there are no numbers.

## v2, 2026-12-29, sha256:8a6f2e26a503

- At the end, the host asks the action layer for all matches. Before, it showed them to a person itself.
- **Not measured yet.** No real model has run on this version, so there are no numbers.

## v1, 2026-12-28, sha256:14003dbcd582

- Work in parts of at most 20 documents, with the progress file read first and written after every part.
- The part inside `<progress_file>` is left out when the long eval measures a strategy without a progress file.
- **Not measured yet.** No real model has run on this version, so there are no numbers.
