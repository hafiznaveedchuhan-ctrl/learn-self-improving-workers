import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { independentSessions, KINDS, RULES, type Cited } from "../src/promotion-rules.ts";

const line = (session: string, document: string | null, source: Cited["source"] = "records", work = session): Cited => ({ session, work, document, source });

test("the code holds the numbers of docs/promotion-rules.md, and nothing else", () => {
  const text = readFileSync(join(import.meta.dirname, "../../docs/promotion-rules.md"), "utf8");
  const words = (cell = "") => cell.split(/, | or /).map((w) => w.trim()).sort();
  const rows = text.split("\n").filter((l) => /^\| (tool|document|supplier|correction) \|/.test(l)).map((l) => l.split("|").map((c) => c.trim()));
  assert.deepEqual(rows.map((r) => r[1]), [...KINDS]);
  for (const [, kind, , sessions, cites, scopes] of rows) {
    const rule = RULES[kind as keyof typeof RULES];
    assert.deepEqual([Number(sessions), words(cites), words(scopes)], [rule.sessions, [...rule.cites].sort(), [...rule.scopes].sort()], kind);
  }
});

test("a retry counts once, and so does a document that comes back every morning", () => {
  assert.equal(independentSessions("supplier", [line("a", "I-1"), line("b", "I-2"), line("c", "I-3")]), 3);
  assert.equal(independentSessions("supplier", [line("a", "I-1", "records", "event-1"), line("b", "I-2", "records", "event-1")]), 1);
  assert.equal(independentSessions("supplier", [line("a", "I-1"), line("b", "I-1"), line("c", "I-1"), line("d", "I-2")]), 2);
  // One session about two documents ties the others together: that is careful, and never too generous.
  assert.equal(independentSessions("supplier", [line("a", "I-1"), line("b", "I-1"), line("b", "I-2"), line("c", "I-2")]), 1);
  assert.equal(independentSessions("tool", [line("a", null, "tool"), line("a", null, "tool"), line("b", null, "tool")]), 2);
});

test("the words of a supplier or of the worker never make a session count", () => {
  for (const kind of KINDS) assert.equal(independentSessions(kind, [line("a", "I-1", "supplier"), line("b", "I-2", "supplier"), line("c", "I-3", "worker")]), 0, kind);
  assert.equal(independentSessions("correction", [line("a", "I-1", "person"), line("b", "I-2", "records")]), 1);
});
