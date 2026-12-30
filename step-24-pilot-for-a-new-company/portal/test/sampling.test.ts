import { describe, expect, it } from "vitest";
import { choose, FEWEST_BY_LOT, LARGE_PAISA, nextShare, type Closed, type Drawn } from "../src/sampling.ts";

const closed = (n: number, more: (i: number) => Partial<Closed> = () => ({})): Closed[] => Array.from({ length: n }, (_, i) => ({ action: `a${i}`, document: `D-${i}`, paisa: 1000, earlier: 10, ...more(i) }));
const none = new Set<string>();
const week = (more: Partial<Drawn> = {}): Drawn => ({ share: 20, random: 10, reviewed: 10, wrong: 0, ...more });

describe("the sampling rule", () => {
  it("draws the share by lot, never fewer than five, and all when fewer were closed", async () => {
    const count = async (n: number, share: number) => (await choose("s1", closed(n), share, none)).length;
    expect([await count(100, 20), await count(101, 20), await count(12, 20), await count(3, 20), await count(0, 20), await count(40, 100)]).toEqual([20, 21, FEWEST_BY_LOT, 3, 0, 40]);
  });
  it("draws the same ones again for the same sample, whatever the order, and others for another sample", async () => {
    const ids = async (sample: string, all = closed(100)) => (await choose(sample, all, 20, none)).map((p) => p.action).sort();
    expect(await ids("s1", closed(100).reverse())).toEqual(await ids("s1"));
    expect(await ids("s2")).not.toEqual(await ids("s1"));
  });
  it("the risk rules add to the lot and never change it", async () => {
    const plain = await choose("s1", closed(100), 20, none);
    const risky = await choose("s1", closed(100, (i) => (i < 30 ? { paisa: LARGE_PAISA, earlier: 0 } : {})), 20, new Set(["D-40"]));
    expect(risky.filter((p) => p.random).map((p) => p.action)).toEqual(plain.map((p) => p.action));
    expect(risky.find((p) => p.action === "a0")!.risks).toEqual(["large", "new_supplier"]);
    expect(risky.find((p) => p.action === "a40")!.risks).toEqual(["new_lesson"]);
    expect((await choose("s1", closed(100, () => ({ paisa: LARGE_PAISA - 1, earlier: 3 })), 20, none)).every((p) => p.risks.length === 0)).toBe(true);
  });
  it("grows after a wrong one, waits for unfinished reviews, and shrinks only on enough evidence", () => {
    const share = (...samples: Drawn[]) => nextShare(samples).share;
    expect(share()).toBe(20);
    expect(share(week({ wrong: 1 }))).toBe(40);
    // One wrong one is enough, also while others still wait.
    expect(share(week({ wrong: 1, reviewed: 3 }))).toBe(40);
    expect(share(week({ share: 80, wrong: 1 }))).toBe(100);
    expect(share(week({ share: 100, wrong: 1 }))).toBe(100);
    expect(share(week({ reviewed: 9 }), ...Array.from({ length: 7 }, () => week({ random: 40, reviewed: 40 })))).toBe(20);
    expect(share(week())).toBe(20);
    // 0 of 72 can still be 5.07 percent. 0 of 74 can't.
    expect(share(week({ random: 72, reviewed: 72 }))).toBe(20);
    expect(share(week({ random: 74, reviewed: 74 }))).toBe(10);
    expect(share(week({ share: 10, random: 200, reviewed: 200 }))).toBe(10);
    // An older sample's error still counts in the range, and one of nine weeks ago does not.
    expect(share(week({ random: 74, reviewed: 74 }), week({ wrong: 1 }))).toBe(20);
    expect(share(...Array.from({ length: 8 }, () => week()), week({ wrong: 5 }))).toBe(10);
  });
});
