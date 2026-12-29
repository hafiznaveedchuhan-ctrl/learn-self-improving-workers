# Changelog of the reader's instructions

Newest first. `reader.md` is the whole text for the reader of invoice files. It shares nothing with the worker's instructions. Each entry names the text by its hash, and the file part of `npm run eval` (in `evals/`) gives the numbers.

## v1, 2026-12-29, sha256:2db132bca6b1

- Copies characters, a page and a confidence for each field. Code reads the characters, looks for them on the page and decides who is asked.
- Measured on 2026-12-29 with `qwen/qwen3.8-27b`, effort none, on 19 of the 20 sample files (f08 is a copy of another): 158 of 160 fields right in files with text, 52 of 55 in scans and photos, **0 wrong fields that nobody was asked about**, 48 fields asked in 11 files, $0.0043 for each file. The right answers of the files are drafts until a person confirms them.
