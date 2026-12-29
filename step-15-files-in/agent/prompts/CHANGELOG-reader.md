# Changelog of the reader's instructions

Newest first. `reader.md` is the whole text for the reader of invoice files. It shares nothing with the worker's instructions. Each entry names the text by its hash, and the file part of `npm run eval` (in `evals/`) gives the numbers.

## v1, 2026-12-29, sha256:2db132bca6b1

- Copies characters, a page and a confidence for each field. Code reads the characters, looks for them on the page and decides who is asked.
- **Not measured yet** on the whole file set.
