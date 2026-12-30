import { runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { monthEnd } from "../../connector/db/month-end.ts";
import { standInReply, type Message } from "../scripts/stand-in.ts";
import type { StoredEvent } from "../src/events.ts";
import { describeEvent } from "../src/record.ts";
import { api, applyFiles, book, careful, last, runJob, seeds, startJob, toolsOf, use, world } from "./fake-world.ts";

// Alone in its file, because 600 invoices take most of a minute.
const KARACHI = "org_karachi_foods";
beforeAll(applyFiles);
afterEach(() => vi.unstubAllGlobals());

describe("a month-end job", () => {
  it("is killed after 300 of 600 invoices, and the next session decides none of them twice", { timeout: 120_000 }, async () => {
    const JOB = "month-end-2026-11";
    const { data, answers } = monthEnd();
    seeds[KARACHI] = data;
    let parts = 0;
    let halfway!: () => void;
    const half = new Promise<void>((done) => (halfway = done));
    world((messages) => {
      const next = standInReply("careful", messages);
      if (parts === 15) {
        halfway();
        return new Promise<object>(() => {}); // The model is still thinking when its session dies.
      }
      if (next[0]![0] === "submit_part") parts += 1;
      return use(...next);
    });
    const first = await startJob(KARACHI, JOB);
    const killed = first.headers.get("x-session-id")!;
    void first.text().catch(() => {});
    await half;
    const before = (await book(KARACHI, JOB).read()).decided;
    expect(before).toHaveLength(300);

    // While the first session lives, a second one may not touch the job.
    expect(last((await runJob(KARACHI, JOB)).events, "session.ended")!.stop.detail).toContain(`${killed} is still at work`);
    // Its model never answers again, and its memory is gone, as after a restart of the Worker. (A real abort crashes the test runner.)
    await runInDurableObject(exports.Session.getByName(killed), (session) => void ((session as unknown as { active: boolean }).active = false));
    expect(((await (await api("GET", `sessions/${killed}`)).json()) as { status: string }).status).toBe("interrupted");

    vi.unstubAllGlobals();
    const { seen, asked: wanted } = world(careful);
    const { id, events } = await runJob(KARACHI, JOB);
    const { events: all } = (await (await api("GET", `sessions/${id}`)).json()) as { events: StoredEvent[] };
    expect(all).toEqual(events);
    // It reads the progress file before anything else, and gets what the first session wrote.
    expect(toolsOf(events)[0]).toMatchObject({ name: "read_progress", permission: "allowed" });
    const asked = seen.filter((s) => s.host === "api.groq.com").map((s) => (JSON.parse(s.body) as { messages: Message[] }).messages);
    expect(JSON.parse(asked[1]!.at(-1)!.content!)).toMatchObject({ progress_file: "Next: KF-1281.", decided: 300, left: 300 });

    // Every document that the model asked for or decided is one that had no verdict.
    const done = new Set(before.map((d) => d.document));
    const calls = asked.flatMap((m) => m.findLast((x) => x.tool_calls)?.tool_calls ?? []);
    const read = calls.flatMap((c) => (c.function.name === "get_invoice" ? [(JSON.parse(c.function.arguments) as { invoice_id: string }).invoice_id] : []));
    expect(new Set(read).size).toBe(300);
    expect(read).toHaveLength(300);
    expect(read.some((document) => done.has(document))).toBe(false);
    const after = (await book(KARACHI, JOB).read()).decided;
    expect(after).toHaveLength(600);
    expect(after.filter((d) => done.has(d.document))).toEqual(before);

    // Old turns left the context, so it stayed small in both sessions.
    expect(describeEvent(events.find((e) => e.type === "context.cleared")!)).toMatch(/context cleared before turn \d+: \d+ old turns/);
    expect(Math.max(...asked.map((m) => JSON.stringify(m).length / 3))).toBeLessThan(60_000);

    // The action layer is asked for each match once. The verdicts are the ones that were planted.
    expect(last(events, "session.ended")!.accepted).toBe(true);
    expect(wanted.flatMap((a) => a.actions.map((w) => w.invoice_id))).toEqual(answers.filter((a) => a.decision === "match").map((a) => a.document));
    expect(after.map((d) => ({ document: d.document, decision: d.decision, code: "code" in d ? d.code : null }))).toEqual(answers.map(({ document, decision, code }) => ({ document, decision, code })));
  });
});
