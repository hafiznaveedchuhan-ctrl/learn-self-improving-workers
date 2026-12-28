import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { monthEnd } from "../../connector/db/month-end.ts";
import { standInReply, type Message } from "../scripts/stand-in.ts";
import { clearOldTurns, estimateTokens } from "../src/context.ts";
import { JobBook } from "../src/job-book.ts";
import { newRun } from "../src/loop.ts";
import { applyFiles, book, careful, last, runJob, seeds, startJob, toolsOf, use, world } from "./fake-world.ts";

const [KARACHI, LAHORE] = ["org_karachi_foods", "org_lahore_traders"];
const seeded = { ...seeds };
beforeAll(applyFiles);
afterEach(() => {
  vi.unstubAllGlobals();
  Object.assign(seeds, seeded);
});

describe("a month-end job", () => {
  it("asks the action layer for all matches at its end, does not wait, and can do that part again", async () => {
    const JOB = "month-end-2026-07";
    const { data, answers } = monthEnd(60);
    seeds[KARACHI] = data;
    const matches = answers.filter((a) => a.decision === "match").map((a) => a.document);
    const first = world(careful);
    first.state.down = true;
    // The verdicts are kept, although nothing could be asked for.
    expect(last((await runJob(KARACHI, JOB)).events, "session.ended")).toMatchObject({ accepted: false, stop: { reason: "failed", detail: expect.stringContaining("Asking again is safe") } });
    expect((await book(KARACHI, JOB).read()).decided).toHaveLength(60);

    // The next start has nothing to decide, so no model is asked. It only asks for the actions.
    vi.unstubAllGlobals();
    const second = world([]);
    const { id, events } = await runJob(KARACHI, JOB);
    expect(second.seen.some((s) => s.host === "api.groq.com")).toBe(false);
    expect(second.asked.flatMap((a) => a.actions)).toEqual(matches.map((invoice_id) => ({ kind: "mark_ready_to_pay", invoice_id, reason: expect.any(String) })));
    expect(second.asked.every((a) => a.org_id === KARACHI && a.user_id === "service" && a.run === id && a.actions.length <= 50)).toBe(true);
    expect(last(events, "actions.asked")).toMatchObject({ counts: { waiting: matches.length }, refused: [] });
    expect(last(events, "session.ended")).toMatchObject({ accepted: true, turns: 0, stop: { reason: "finished" } });
    expect(last(events, "session.ended")!.result!.documents).toHaveLength(60);

    // The records of one document change. Its verdict is open again, and nothing is asked for until it has a new one.
    const changed = matches.at(-1)!;
    seeds[KARACHI]!.invoices.find((i) => i.id === changed)!.total += 1;
    vi.unstubAllGlobals();
    const third = world([{ finish_reason: "stop", message: { content: "enough" } }]);
    // The first look finds every verdict in its place. The recheck at the end takes this one back.
    expect(last((await runJob(KARACHI, JOB)).events, "session.ended")).toMatchObject({ accepted: false, stop: { reason: "incomplete", detail: expect.stringContaining(changed) } });
    expect(third.asked).toEqual([]);
  });

  it("keeps one company's progress file from the other", async () => {
    const JOB = "month-end-2026-10";
    world([use(["read_progress", {}]), use(["write_progress", { text: "SECRET of Karachi: Indus Rice always overbills" }]), { finish_reason: "stop", message: { content: "enough" } }]);
    const mine = await runJob(KARACHI, JOB);
    expect(last(mine.events, "session.ended")).toMatchObject({ accepted: false, stop: { reason: "incomplete" } });
    vi.unstubAllGlobals();

    // The same job name, from the other company. Extra words in the call change nothing: no tool takes a company or a job.
    const { seen } = world([use(["read_progress", { company: "karachi-foods", org_id: KARACHI, job: JOB }]), use(["read_progress", {}]), { finish_reason: "stop", message: { content: "enough" } }]);
    const other = await runJob(LAHORE, JOB);
    expect(toolsOf(other.events).map((e) => e.error?.slice(0, 13))).toEqual(["Invalid input", undefined]);
    const heard = seen.map((s) => s.body).join("\n");
    expect(heard).toContain("Empty: this is the first session of this job.");
    expect(heard).not.toContain("SECRET");
    expect((await book(LAHORE, JOB).read()).progress).toBe("");
    // The next month of the same company starts with an empty file too.
    expect((await book(KARACHI, "month-end-2026-11b").read()).progress).toBe("");
    expect((await book(KARACHI, JOB).read()).progress).toContain("SECRET");
  });

  it("makes a session read the file first, and takes no name that could reach another job", async () => {
    world([use(["list_open_invoices", {}], ["read_progress", {}]), use(["submit_part", { documents: [] }]), use(["mark_ready_to_pay", { invoice_id: "KF-501", reason: "x" }]), { finish_reason: "stop", message: { content: "enough" } }]);
    const { events } = await runJob(KARACHI, "month-end-2026-09");
    expect(toolsOf(events).map((e) => [e.name, e.permission, e.error?.split(" ").slice(0, 4).join(" ")])).toEqual([
      ["list_open_invoices", "denied", "Call read_progress first, alone:"],
      ["read_progress", "allowed", undefined],
      ["submit_part", "allowed", "This part is empty."],
      ["mark_ready_to_pay", "denied", "A month-end job does"],
    ]);
    for (const job of ["../org_karachi_foods/month-end-2026-10", "month-end-2026-13", "month-end-2026-10/x", ""]) expect((await startJob(LAHORE, job)).status).toBe(400);
  });

  it("refuses a wrong verdict with its reason, keeps the right ones, and sets a document aside after three refusals", async () => {
    const wrong = (messages: Message[]) => standInReply("careless", messages);
    world((messages) => use(...wrong(messages)));
    const { events } = await runJob(KARACHI, "month-end-2026-08");
    const end = last(events, "session.ended")!;
    expect(end).toMatchObject({ accepted: false, stop: { reason: "incomplete" } });
    expect(toolsOf(events).filter((e) => e.name === "submit_part")).toHaveLength(3);
    const kept = (await book(KARACHI, "month-end-2026-08").read()).decided;
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.every((d) => d.decision === "match")).toBe(true);
    vi.unstubAllGlobals();
    // A careful session goes on with what is left.
    world(careful);
    expect((await runJob(KARACHI, "month-end-2026-08")).events.at(-1)).toMatchObject({ type: "session.ended", accepted: true });
  });
});

describe("the book of a job", () => {
  it("keeps the first verdict, and stops a session that lost the job", () => {
    const store = new Map<string, unknown>();
    const notes = new JobBook({ get: (k) => store.get(k) as never, put: (k, v) => void store.set(k, v), delete: (k) => store.delete(k), list: ({ prefix }) => [...store].filter(([k]) => k.startsWith(prefix)) as never });
    const verdict = { document: "A", decision: "match" } as never;
    notes.hold("one");
    expect(notes.decide("one", [verdict])).toEqual(["A"]);
    expect(notes.decide("one", [verdict])).toEqual([]);
    notes.hold("two");
    for (const write of [() => notes.decide("one", [verdict]), () => notes.writeProgress("one", "x"), () => notes.reopen("one", ["A"])]) expect(write).toThrow("taken over");
  });
});

describe("clearing old turns", () => {
  const turn = (n: number, name = "get_invoice") => [
    { role: "assistant" as const, content: [{ type: "thinking" as const, thinking: "hm", signature: "s" }, { type: "tool_use" as const, id: `t${n}`, name, input: {} }] },
    { role: "user" as const, content: [{ type: "tool_result" as const, tool_use_id: `t${n}`, content: `${n}`.repeat(3000) }] },
  ];
  const rules = { clear_over_tokens: 2000, keep_turns: 2 };

  it("keeps the question, the progress file and the newest turns, each call with its result", () => {
    const messages = [...newRun("go").messages, ...turn(1, "read_progress"), ...turn(2), ...turn(3), ...turn(4), ...turn(5)];
    const before = estimateTokens(messages);
    const cleared = clearOldTurns(messages, rules)!;
    expect(cleared).toMatchObject({ turns: 2, results: 2, tokens_before: before });
    expect(cleared.tokens_after).toBeLessThan(before);
    const ids = (type: string) => messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).flatMap((b) => (b.type === type ? ["tool_use_id" in b ? b.tool_use_id : "id" in b ? b.id : ""] : []));
    expect(ids("tool_use")).toEqual(["t1", "t4", "t5"]);
    expect(ids("tool_result")).toEqual(["t1", "t4", "t5"]);
    // Claude's API refuses thinking whose history changed.
    expect(ids("thinking")).toEqual([]);
    expect(messages[0]!.content).toMatch(/^go\n\n\[Older turns were cleared/);
    messages.push(...turn(6), ...turn(7));
    clearOldTurns(messages, rules);
    expect((messages[0]!.content as string).match(/Older turns/g)).toHaveLength(1);
  });

  it("does nothing while the messages are short, or when only the newest turns are left", () => {
    const short = [...newRun("go").messages];
    expect(clearOldTurns(short, rules)).toBeUndefined();
    const two = [...newRun("go").messages, ...turn(1), ...turn(2)];
    expect(clearOldTurns(two, rules)).toBeUndefined();
    expect(two).toHaveLength(5);
  });
});
