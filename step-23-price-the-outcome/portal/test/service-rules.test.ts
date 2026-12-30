import { describe, expect, it } from "vitest";
import { symptomsIn, type Facts } from "../src/alert-rules.ts";
import { SLO_SCHEDULE } from "../src/config.ts";
import { budgetLeft, businessMinutes, countMornings, countTimed, standing } from "../src/service-levels.ts";
import config from "../cloudflare.config.ts?raw";

// The counting and the rules of the alerts, without a database. SERVICE.md says the same in words.

const at = (text: string) => new Date(text);
const KARACHI = "Asia/Karachi"; // Five hours before UTC, all year.

describe("business time", () => {
  it("counts Monday to Friday, nine to five, by the company's own clock", () => {
    expect(businessMinutes(at("2027-01-11T04:00:00Z"), at("2027-01-11T08:00:00Z"), KARACHI)).toBe(240); // Monday, 09:00 to 13:00
    expect(businessMinutes(at("2027-01-08T11:00:00Z"), at("2027-01-11T05:00:00Z"), KARACHI)).toBe(120); // Friday 16:00 to Monday 10:00
    expect(businessMinutes(at("2027-01-09T05:00:00Z"), at("2027-01-10T12:00:00Z"), KARACHI)).toBe(0); // A weekend
    expect(businessMinutes(at("2027-01-11T04:00:00Z"), at("2027-01-18T04:00:00Z"), KARACHI)).toBe(5 * 480);
    // The clocks of London change on Sunday 2027-03-28. The Monday after it has its eight hours.
    expect(businessMinutes(at("2027-03-26T17:00:00Z"), at("2027-03-29T16:00:00Z"), "Europe/London")).toBe(480);
  });
});

describe("a level", () => {
  const minutes = (from: Date, to: Date) => (to.getTime() - from.getTime()) / 60_000;
  it("counts what is late and not done as missed, and leaves out what is not due yet", () => {
    const from = at("2027-01-11T04:00:00Z");
    const now = at("2027-01-11T06:00:00Z");
    const counted = countTimed(
      [
        { document: "in time", from, done: at("2027-01-11T04:30:00Z") },
        { document: "too late", from, done: at("2027-01-11T04:31:00Z") },
        { document: "never", from, done: null },
        { document: "just came", from: at("2027-01-11T05:45:00Z"), done: null },
      ],
      30, now, minutes);
    expect(counted).toEqual({ met: 1, of: 3, waiting: 1, late: [expect.objectContaining({ document: "never" })] });
  });
  it("is missed when more cases failed than its error budget has", () => {
    expect(standing({ met: 19, of: 20, target: 0.95 })).toBe("met");
    expect(standing({ met: 18, of: 20, target: 0.95 })).toBe("missed");
    expect(standing({ met: 0, of: 0, target: 0.95 })).toBe("nothing to measure yet");
    expect(budgetLeft({ met: 98, of: 100, target: 0.95 })).toBeCloseTo(3);
  });
  it("expects a report on every day of the calendar, so a morning that never rang is a missed one", () => {
    const company = { first: "2027-01-10", since: at("2026-12-20T00:00:00Z"), morning: "07:00:00", timeZone: KARACHI };
    const reports = new Map([["2027-01-10", at("2027-01-10T02:10:00Z")], ["2027-01-11", at("2027-01-11T05:00:00Z")]]); // 07:10, and 10:00: too late
    expect(countMornings(reports, { ...company, now: at("2027-01-13T03:00:00Z") })).toEqual({ met: 1, of: 3, waiting: 1, late: 1 }); // 08:00 on the 13th
    expect(countMornings(reports, { ...company, now: at("2027-01-13T04:01:00Z") })).toEqual({ met: 1, of: 4, waiting: 0, late: 2 }); // 09:01
    expect(countMornings(new Map(), { ...company, first: null, now: at("2027-01-13T03:00:00Z") }).of).toBe(0);
  });
});

describe("the symptoms", () => {
  const now = at("2027-01-11T06:00:00Z");
  const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
  const none = { day: { hits: 0, of: 0 }, before: { hits: 0, of: 0 } };
  const well: Facts = {
    now, page: "/service/x", hold: null, inbox: { waiting: 0, oldest: null }, pause: null, failedRun: null, runs: none, undelivered: 0,
    budget: { dollars: 100, used: 10, month: "January" } as Facts["budget"],
    cases: { lateTriage: [], lateAnswers: [], held: none, missed: [] },
  };
  const late = [{ document: "KF-501", from: ago(300), done: null }];
  const seen = (change: Partial<Facts>) => symptomsIn({ ...well, ...change }).seen.map((s) => s.symptom);
  const cases = (change: Partial<NonNullable<Facts["cases"]>>) => ({ cases: { ...well.cases!, ...change } });

  it("a company that is well has none", () => expect(seen({})).toEqual([]));
  it.each<[string, Partial<Facts>, Partial<Facts>]>([
    ["inbox_growing", { inbox: { waiting: 1, oldest: ago(30) } }, { inbox: { waiting: 50, oldest: ago(29) } }],
    ["worker_stopped", { pause: { since: ago(20), decides: false } }, { pause: { since: ago(19), decides: false } }],
    ["dead_letters", { undelivered: 1 }, {}],
    ["errors_rising", { runs: { day: { hits: 1, of: 5 }, before: { hits: 0, of: 40 } } }, { runs: { day: { hits: 4, of: 4 }, before: { hits: 0, of: 40 } } }],
    ["case_silent", cases({ lateTriage: late }), {}],
    ["answer_waiting", cases({ lateAnswers: late }), {}],
    ["holds_rising", cases({ held: { day: { hits: 5, of: 10 }, before: { hits: 30, of: 100 } } }), cases({ held: { day: { hits: 49, of: 100 }, before: { hits: 30, of: 100 } } })],
    ["level_missed", cases({ missed: ["triage"] }), {}],
    ["budget_near", { budget: { dollars: 10, used: 8, month: "January" } as Facts["budget"] }, { budget: { dollars: 10, used: 7.99, month: "January" } as Facts["budget"] }],
    ["hold_long", { hold: ago(240) }, { hold: ago(239) }],
  ])("%s is seen from its limit on, and not before", (symptom, there, not) => {
    expect(seen(there)).toEqual([symptom]);
    expect(seen(not)).toEqual([]);
  });
  it("a company's first days are compared with nothing", () => {
    const first = { day: { hits: 9, of: 10 }, before: { hits: 0, of: 4 } };
    expect(seen({ runs: first, ...cases({ held: first }) })).toEqual([]);
  });
  it("a worker that waits for a manager's decision is told at once", () => expect(seen({ pause: { since: ago(1), decides: true } })).toEqual(["worker_stopped"]));
  it("a hold explains what waits, and never hides the budget or a missed level", () => {
    const all = { inbox: { waiting: 9, oldest: ago(99) }, undelivered: 2, pause: { since: ago(99), decides: true }, budget: { dollars: 1, used: 1, month: "January" } as Facts["budget"], ...cases({ lateTriage: late, missed: ["triage"] }) };
    expect(seen({ ...all, hold: ago(5) })).toEqual(["budget_near", "level_missed"]);
    // What was not looked for is not said to be over either.
    expect(symptomsIn({ ...well, hold: ago(5) }).judged).not.toContain("case_silent");
  });
  it("says nothing about cases when the case record did not answer", () => {
    const { judged } = symptomsIn({ ...well, cases: undefined });
    for (const symptom of ["case_silent", "answer_waiting", "holds_rising", "level_missed"]) expect(judged).not.toContain(symptom);
    expect(judged).toContain("inbox_growing");
  });
  it("links to the case, the file or the run", () => {
    const link = (change: Partial<Facts>) => symptomsIn({ ...well, ...change }).seen[0]!.link;
    expect(link(cases({ lateTriage: late }))).toBe("/cases/KF-501");
    expect(link(cases({ lateTriage: [{ document: "file:7", from: ago(300), done: null }] }))).toBe("/files/7");
    expect(link({ undelivered: 1, failedRun: "r1" })).toBe("/payment-runs/r1");
  });
});

it("the slo job has a bell of its own, with the same words in both places", () => {
  expect(config).toContain(`triggers.scheduled({ schedule: "${SLO_SCHEDULE}" })`);
});
