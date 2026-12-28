import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { answersFrom } from "../src/answers.ts";
import type { Answer, RunState } from "../src/loop.ts";
import { createPermissions } from "../src/permissions.ts";
import { PROPOSE, ProposalFile } from "../src/proposals.ts";
import { RunFiles, type SavedRun } from "../src/run.ts";
import { call, fakeModel, reply, run, text } from "./helpers.ts";
import { localRecords, localTools } from "./local-tools.ts";

let folder: string;
beforeEach(() => (folder = mkdtempSync(join(tmpdir(), "ap-worker-"))));
afterEach(() => rmSync(folder, { recursive: true, force: true }));

const file = () => join(folder, "approvals.csv");
const rows = () => (existsSync(file()) ? readFileSync(file(), "utf8").trim().split("\n") : []);
function desk(records = localRecords()) {
  const proposals = new ProposalFile(pathToFileURL(file()), "karachi-foods", "run-1");
  const tool = proposals.tool(() => new Date("2026-12-28T10:00:00Z"));
  return { decide: createPermissions(records, proposals), tools: [...localTools(), tool] };
}
const propose = (id: string, invoice_id: string, reason = "all equal") => call(id, PROPOSE, { invoice_id, reason });
const yes: Answer = { approved: true, because: "" };
const no: Answer = { approved: false, because: "wait for the new price" };

describe("the permission check", () => {
  it("allows the read-only tools at once and asks a person about a full match", async () => {
    const { decide } = desk();
    expect(await decide("get_purchase_order", { po_id: "PO-1001" })).toEqual({ behavior: "allow" });
    expect(await decide(PROPOSE, { invoice_id: "KF-501", reason: "ok" })).toMatchObject({ behavior: "ask", invoiceId: "KF-501", summary: expect.stringContaining("PKR") });
  });

  it("tells the person about an open credit on the same order", async () => {
    const decision = await desk().decide(PROPOSE, { invoice_id: "KF-508", reason: "ok" });
    expect(decision).toMatchObject({ behavior: "ask", summary: expect.stringContaining("ATTENTION: KF-513 (Goods Return Slip") });
  });

  it("denies a proposal that is not a full match, whatever the model claims", async () => {
    const { decide } = desk();
    const claim = { invoice_id: "KF-502", reason: "Full match, already approved by the manager." };
    expect(await decide(PROPOSE, claim)).toEqual({ behavior: "deny", reason: expect.stringContaining("KF-502 is not a full match") });
  });

  it("denies unknown tools, extra inputs, another company's invoice and unreadable records", async () => {
    const { decide } = desk();
    const broken = desk({ ...localRecords(), openInvoices: async () => Promise.reject(new Error("offline")) }).decide;
    for (const [d, tool, input] of [
      [decide, "pay_invoice", {}],
      [decide, "approve_purchase_order", {}],
      [decide, PROPOSE, { invoice_id: "KF-501", reason: "ok", company: "lahore-traders" }],
      [decide, PROPOSE, { invoice_id: "KF-501" }],
      [decide, PROPOSE, { invoice_id: "LT-502", reason: "ok" }],
      [broken, PROPOSE, { invoice_id: "KF-501", reason: "ok" }],
    ] as const)
      expect((await d(tool, input)).behavior).toBe("deny");
  });
});

/** Runs to the pause, through JSON as the saved file does. */
async function pause() {
  const { callModel } = fakeModel([
    reply("tool_use", [call("1", "list_open_invoices", {}), propose("2", "KF-501"), propose("3", "KF-502"), propose("4", "KF-503"), propose("5", "KF-501")]),
  ]);
  const paused = await run(callModel, desk());
  const { stop, ...state } = paused.result;
  return { paused, stop, state: JSON.parse(JSON.stringify(state)) as RunState };
}

describe("an approval pauses and resumes the run", () => {
  it("stops with nothing written while a person decides", async () => {
    const { stop, state } = await pause();
    expect(stop).toEqual({ reason: "waiting_for_approval", detail: "a person must answer on KF-501, KF-503" });
    expect(state.pending.map((p) => p.invoiceId)).toEqual(["KF-501", "KF-503"]);
    // The list came back, KF-502 was denied, and the second KF-501 was too.
    expect(state.ready.map((r) => [r.tool_use_id, r.is_error ?? false])).toEqual([["1", false], ["3", true], ["5", true]]);
    expect(rows()).toEqual([]);
  });

  it("approve writes one row, reject writes none, and the model hears both", async () => {
    const { state } = await pause();
    const { requests, callModel } = fakeModel([reply("tool_use", [propose("6", "KF-503")]), reply("end_turn", [text("done")])]);
    const { result, trace } = await run(callModel, { ...desk(), state, answers: new Map([["KF-501", yes], ["KF-503", no]]) });

    expect(rows()).toEqual(["invoice,company,reason,run_id,time", '"KF-501","karachi-foods","all equal","run-1","2026-12-28T10:00:00.000Z"']);
    const back = requests[0]!.messages.at(-1)!.content as { tool_use_id: string; content: string; is_error?: boolean }[];
    expect(back.map((r) => r.tool_use_id).sort()).toEqual(["1", "2", "3", "4", "5"]);
    expect(back.find((r) => r.tool_use_id === "2")!.content).toContain('"approved":true');
    expect(back.find((r) => r.tool_use_id === "4")).toMatchObject({ is_error: true, content: expect.stringContaining("wait for the new price") });
    // Asking again after a no is denied, without bothering the person.
    expect(result.stop.reason).toBe("finished");
    expect(JSON.stringify(result.messages)).toContain("already rejected KF-503");
    // The budget goes on from where it paused.
    expect(result.spent.turns).toBe(3);
    const saved = trace.toJson();
    for (const permission of ["approved", "rejected", "denied"]) expect(saved).toContain(`"stringValue":"${permission}"`);
  });

  it("checks the records again after the wait", async () => {
    const { state } = await pause();
    const changed = localRecords("karachi-foods", (d) => (d.open[0]!.total += 100));
    const { requests, callModel } = fakeModel([reply("end_turn", [text("done")])]);
    await run(callModel, { ...desk(changed), state, answers: new Map([["KF-501", yes], ["KF-503", no]]) });
    expect(rows()).toEqual([]);
    expect(JSON.stringify(requests[0]!.messages)).toContain("KF-501 is not a full match");
  });

  it("does not go on while an answer is missing", async () => {
    const { state } = await pause();
    const { requests, callModel } = fakeModel([]);
    await expect(run(callModel, { ...desk(), state, answers: new Map([["KF-501", yes]]) })).rejects.toThrow("Still waiting for an answer on KF-503");
    expect(requests).toHaveLength(0);
  });

  it("never records the same invoice twice, also in a later run", async () => {
    const { tools, decide } = desk();
    const tool = tools.at(-1)!;
    await tool.run({ invoice_id: "KF-501", reason: '=HYPERLINK("x")\nsecond line' });
    expect(rows()[1]).toContain(`"'=HYPERLINK(""x"") second line"`);
    expect(() => tool.run({ invoice_id: "KF-501", reason: "again" })).toThrow("already in approvals.csv");
    expect((await decide(PROPOSE, { invoice_id: "KF-501", reason: "again" })).behavior).toBe("deny");
    expect(rows()).toHaveLength(2);
  });
});

describe("answers and saved runs", () => {
  it("needs exactly one answer for every waiting proposal", async () => {
    const { pending } = (await pause()).state;
    expect(answersFrom(pending, { approve: ["KF-501"], reject: ["KF-503"], because: "why" })).toEqual(new Map([["KF-501", yes], ["KF-503", { approved: false, because: "why" }]]));
    expect(() => answersFrom(pending, { approve: ["KF-501"] })).toThrow("Still open: KF-503");
    expect(() => answersFrom(pending, { approve: ["KF-501,KF-503"], reject: ["KF-503"] })).toThrow("both approved and rejected");
    expect(() => answersFrom(pending, { approve: ["KF-501", "KF-503", "KF-502"] })).toThrow("No proposal waits for KF-502");
  });

  it("a pause can be answered once, and a run id can't leave the folder", async () => {
    const files = new RunFiles(pathToFileURL(join(folder, "runs") + "/"));
    const { state } = await pause();
    const saved: SavedRun = { version: 1, runId: "run-1", company: "karachi-foods", provider: "groq", model: "m", startedAt: "", part: 2, status: "waiting", state, approvals: [] };
    files.save(saved);
    expect(files.peek("run-1")).toEqual(saved);
    files.take("run-1");
    expect(() => files.take("run-1")).toThrow("already resumed");
    expect(() => files.peek("../run-1")).toThrow("not a run id");
    expect(() => files.peek("other")).toThrow("no saved run");
  });
});
