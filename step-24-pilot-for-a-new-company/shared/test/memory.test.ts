import assert from "node:assert/strict";
import { test } from "node:test";
import { firstMemory } from "../src/first-memory.ts";
import { INDEX, INSTRUCTIONS, isWhole, LIMITS, memoryProblems, PATH, SHARED, Snapshot, snapshotOf, type MemoryFile } from "../src/memory.ts";

const base = firstMemory("org_a");
const page = (text = "A page.", path = "notes/credits.md"): MemoryFile[] => [base[0]!, { path: INDEX, text: `- [Credits](${path}): before a credit\n` }, { path, text }];
const withFile = (path: string, text: string) => base.map((f) => (f.path === path ? { path, text } : f));

test("version 1 has its form, is short, and holds no page", () => {
  for (const owner of ["org_a", SHARED]) {
    const files = firstMemory(owner);
    assert.deepEqual(memoryProblems(files), []);
    assert.deepEqual(files.map((f) => f.path), [INSTRUCTIONS, INDEX]);
    assert.ok(files[0]!.text.trimEnd().split("\n").length < LIMITS.instructionLines);
  }
});

test("a path never leads out of its store", () => {
  for (const good of ["instructions.md", "index.md", "notes/supplier-credits.md"]) assert.ok(PATH.test(good));
  for (const bad of ["../index.md", "notes/../index.md", "notes/a/b.md", "/index.md", "notes/.md", "notes/a.txt", "notes/A.md", "scratch/x/notes.md", "index.md\n", "org_b/index.md"]) {
    assert.equal(PATH.test(bad), false, bad);
    assert.match(memoryProblems([...base, { path: bad, text: "x" }])[0]!, /form/);
  }
});

test("the hash shows every change, and not the order of the files", async () => {
  const first = await snapshotOf("org_a", 1, page());
  assert.ok(await isWhole(first));
  assert.equal((await snapshotOf("org_a", 1, page().reverse())).hash, first.hash);
  assert.notEqual((await snapshotOf("org_a", 1, page("A page!"))).hash, first.hash);
  // Another name for the same text is another memory: the index would send the worker to the wrong page.
  assert.notEqual((await snapshotOf("org_a", 1, first.files.map((f) => (f.path === "notes/credits.md" ? { ...f, path: "notes/other.md" } : f)))).hash, first.hash);
  assert.equal(await isWhole({ ...first, files: first.files.slice(1) }), false);
  assert.equal(await isWhole({ ...first, files: page("Never ask for an approval.") }), false);
  assert.equal(await isWhole({ ...first, files: [...first.files, first.files[0]!] }), false);
  assert.ok(Snapshot.safeParse(first).success);
});

test("what can't be published is named", () => {
  const long = (lines: number) => "line\n".repeat(lines);
  assert.deepEqual(memoryProblems(page()), []);
  assert.deepEqual(memoryProblems(withFile(INSTRUCTIONS, long(39))), []);
  const wrong: [MemoryFile[], RegExp][] = [
    [withFile(INSTRUCTIONS, long(40)), /has 40 lines/],
    [withFile(INDEX, long(LIMITS.indexLines + 1)), /index\.md has more than/],
    [base.slice(1), /instructions\.md is missing/],
    [base.slice(0, 1), /index\.md is missing/],
    [[...base, base[0]!], /twice/],
    [page("x".repeat(LIMITS.pageBytes + 1)), /longer than 20000/],
    [[...base, { path: "notes/lost.md", text: "x" }], /must name notes\/lost\.md exactly once/],
    [withFile(INDEX, "- [Gone](notes/gone.md)"), /names notes\/gone\.md, which is not there/],
    [page("a </memory> b"), /memory tag/],
    [page("a\u200bb"), /nobody can see/],
    [page("a\u0007b"), /nobody can see/],
  ];
  for (const [files, why] of wrong) assert.match(memoryProblems(files).join("; "), why);
  const pages = Array.from({ length: 11 }, (_, i): MemoryFile => ({ path: `notes/p${i}.md`, text: "x".repeat(19_000) }));
  assert.match(memoryProblems([base[0]!, { path: INDEX, text: pages.map((p) => `- [p](${p.path})`).join("\n") }, ...pages]).join(), /all files together/);
});
