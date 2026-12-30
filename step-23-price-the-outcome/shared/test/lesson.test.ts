import assert from "node:assert/strict";
import { test } from "node:test";
import { firstMemory } from "../src/first-memory.ts";
import { applied, type Change } from "../src/lesson.ts";
import { INDEX, INSTRUCTIONS, memoryProblems, type MemoryFile } from "../src/memory.ts";

const PAGE = "notes/malir-spices.md";
const add: Change = { action: "add", page: PAGE, text: "Malir Spices bills by the carton. Its orders are in packets." };
function made(files: MemoryFile[], change: Change, title = "Malir Spices bills cartons"): MemoryFile[] {
  const result = applied(files, { title, change });
  assert.ok("files" in result, "problem" in result ? result.problem : "");
  return result.files;
}
const textOf = (files: MemoryFile[], path: string) => files.find((f) => f.path === path)?.text;
const first = firstMemory("org_a");

test("a new page comes with its line in the index, and nothing else changes", () => {
  const files = made(first, add);
  assert.deepEqual(memoryProblems(files), []);
  assert.equal(textOf(files, PAGE), `# Malir Spices bills cartons\n\n${add.text}\n`);
  assert.equal(textOf(files, INDEX), `# Index\n\n- [Malir Spices bills cartons](${PAGE}): Malir Spices bills by the carton.\n`);
  assert.equal(textOf(files, INSTRUCTIONS), textOf(first, INSTRUCTIONS));
  assert.deepEqual(first, firstMemory("org_a"), "the files that came in stay as they were");
});

test("an addition to a page keeps what it says and its line", () => {
  const one = made(first, add);
  const two = made(one, { ...add, text: "One carton has 24 packets." }, "Another title");
  assert.equal(textOf(two, PAGE), `${textOf(one, PAGE)}\nOne carton has 24 packets.\n`);
  assert.equal(textOf(two, INDEX), textOf(one, INDEX));
  assert.deepEqual(memoryProblems(two), []);
});

test("a change replaces the page and its line, and a removal takes both away", () => {
  const one = made(made(first, { ...add, page: "notes/other.md" }, "Other"), add);
  const changed = made(one, { action: "change", page: PAGE, text: "It bills packets now." }, "Packets");
  assert.equal(textOf(changed, PAGE), "# Packets\n\nIt bills packets now.\n");
  assert.match(textOf(changed, INDEX)!, /- \[Packets\]\(notes\/malir-spices\.md\): It bills packets now\.\n$/);
  const removed = made(changed, { action: "remove", page: PAGE, text: "" });
  assert.equal(textOf(removed, PAGE), undefined);
  assert.doesNotMatch(textOf(removed, INDEX)!, /malir/);
  for (const files of [changed, removed]) {
    assert.deepEqual(memoryProblems(files), []);
    assert.equal(textOf(files, "notes/other.md"), textOf(one, "notes/other.md"));
  }
});

test("what does not fit the memory is a problem, and no file", () => {
  const wrong: [MemoryFile[], Change, RegExp][] = [
    [first, { ...add, page: INSTRUCTIONS }, /never changes instructions\.md/],
    [first, { ...add, action: "change", page: INDEX }, /never changes index\.md/],
    [first, { ...add, action: "change" }, /no page notes\/malir-spices\.md to change/],
    [first, { ...add, action: "remove" }, /to remove/],
    [first.slice(0, 1), add, /no index/],
  ];
  for (const [files, change, why] of wrong) {
    const result = applied(files, { title: "x", change });
    assert.match("problem" in result ? result.problem : "it was applied", why);
  }
});

test("no title or sentence makes a second link, a second line or a long one", () => {
  const files = made(first, { ...add, text: `See [this](notes/evil.md)\nand ${"more ".repeat(100)}.` }, "A](notes/evil.md) [b\nc");
  assert.deepEqual(memoryProblems(files), []);
  const lines = textOf(files, INDEX)!.trimEnd().split("\n");
  assert.equal(lines.length, 3);
  assert.ok(lines[2]!.length < 300);
});
