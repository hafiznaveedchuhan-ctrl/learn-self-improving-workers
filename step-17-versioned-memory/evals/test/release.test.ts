import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { uncommitted } from "../../agent/scripts/files.ts";
import { EVALS } from "../src/cases.ts";
import { FAULTS } from "../../shared/src/faults.ts";
import { compareCanary, comparisonTable, stateOf, stillCounts, whyNoDrill, whyNotAll, type CompanyNumbers } from "../src/release.ts";

const company = (org_id: string, more: Partial<CompanyNumbers> = {}): CompanyNumbers => ({ org_id, closed: 20, dollars: 0.2, runs: 7, open_runs: 0, accepted_runs: 7, sent_back: 1, rejected: 0, stand_in: false, documents: { code: 15, agent: 10, undecided: 0 }, ...more });
const [DAY, now] = [86_400_000, new Date("2027-01-20T00:00:00Z")];
const daysAgo = (n: number) => new Date(now.getTime() - n * DAY);
/** A folder with a repository and nothing committed in it. */
const repository = (use: (folder: string) => void) => {
  const folder = mkdtempSync(join(tmpdir(), "release-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: folder });
    use(folder);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
};

test("a canary that is as good as the others may go to all after a week, and not before", () => {
  const same = compareCanary([company("org_a"), company("org_b"), company("org_c")], ["org_a"]);
  assert.deepEqual(same.worse, []);
  assert.deepEqual(same.others.companies, ["org_b", "org_c"]);
  assert.deepEqual(whyNotAll(same, daysAgo(7), now, undefined, false), []);
  assert.match(whyNotAll(same, daysAgo(6.9), now, "I am in a hurry", false).join(), /6\.9 days, and a release needs 7/);
});

test("what is worse stops the release until a person gives a reason", () => {
  const worse = compareCanary([company("org_a", { dollars: 0.3, accepted_runs: 5, rejected: 5, documents: { code: 15, agent: 5, undecided: 5 } }), company("org_b")], ["org_a"]);
  assert.equal(worse.worse.length, 4);
  assert.equal(whyNotAll(worse, daysAgo(8), now, undefined, false).length, 4);
  assert.equal(whyNotAll(worse, daysAgo(8), now, "  ", false).length, 4);
  assert.deepEqual(whyNotAll(worse, daysAgo(8), now, "Their supplier changed all prices that week", false), []);
  assert.match(comparisonTable(worse), /\$0\.01500 \| \$0\.01000/);
  // Exactly at the limits is still allowed.
  assert.deepEqual(compareCanary([company("org_a", { dollars: 0.24, documents: { code: 0, agent: 17, undecided: 3 } }), company("org_b", { documents: { code: 0, agent: 18, undecided: 2 } })], ["org_a"]).worse, []);
});

test("a canary that has shown nothing is never enough, whatever the reason", () => {
  const idle = compareCanary([company("org_a", { closed: 0, runs: 1, open_runs: 1 }), company("org_b")], ["org_a"]);
  assert.equal(whyNotAll(idle, daysAgo(9), now, "trust me", false).length, 2);
  assert.deepEqual(whyNotAll(idle, daysAgo(0), now, "trust me", true), ["no run has finished at the canary"]);
  assert.match(compareCanary([company("org_a")], ["org_a"]).worse.join(), /nothing to compare with/);
});

test("a passed check counts for one day, for exactly these files, and a stand-in's only in a rehearsal", () => {
  const gate = { state: "x", stand_in: false, time: daysAgo(0.5).toISOString() };
  assert.equal(stillCounts(gate, "x", false, now), true);
  assert.equal(stillCounts(gate, "y", false, now), false);
  assert.equal(stillCounts({ ...gate, time: daysAgo(1.1).toISOString() }, "x", false, now), false);
  assert.equal(stillCounts({ ...gate, stand_in: true }, "x", false, now), false);
  assert.equal(stillCounts({ ...gate, stand_in: true }, "x", true, now), true);
  assert.equal(stillCounts(undefined, "x", true, now), false);
});

test("any changed file of a part asks for a new check, and a lock file does not", () =>
  repository((folder) => {
    mkdirSync(join(folder, "agent"));
    const write = (name: string, text: string) => writeFileSync(join(folder, "agent", name), text);
    write("models.yaml", "a");
    const before = stateOf(folder);
    write("agent.lock.json", "{}");
    assert.equal(stateOf(folder), before);
    write("models.yaml", "b");
    assert.notEqual(stateOf(folder), before);
  }));

test("a models.yaml that git does not have is no reviewed set", () =>
  repository((folder) => {
    writeFileSync(join(folder, "models.yaml"), "a");
    writeFileSync(join(folder, "other.txt"), "a");
    assert.deepEqual(uncommitted(folder), ["models.yaml"]);
    // Hidden from git is not committed either.
    writeFileSync(join(folder, ".gitignore"), "models.yaml\n");
    assert.deepEqual(uncommitted(folder), ["models.yaml"]);
  }));

test("no release without a fault drill of the same files, at the canary, under every fault", () => {
  const drill = { state: "s1", company: "org_a", faults: [...FAULTS], time: new Date().toISOString() };
  assert.deepEqual(whyNoDrill(drill, "s1", ["org_a"]), []);
  assert.match(whyNoDrill(undefined, "s1", ["org_a"]).join(), /no fault drill has passed/);
  assert.match(whyNoDrill(drill, "s2", ["org_a"]).join(), /a file has changed/);
  assert.match(whyNoDrill(drill, "s1", ["org_b"]).join(), /which is not the canary/);
  assert.match(whyNoDrill({ ...drill, faults: FAULTS.slice(1) }, "s1", ["org_a"]).join(), /left out api_overload/);
});

test("a rehearsal never reaches a deployed host, and a release says what it needs", () => {
  const release = (...args: string[]) => {
    const { status, stderr } = spawnSync(process.execPath, ["scripts/release.ts", ...args], { cwd: EVALS, encoding: "utf8", windowsHide: true, env: { ...process.env, AGENT_HOST_URL: "https://host.invalid", OPERATOR_KEY: "k" } });
    return { status, stderr };
  };
  assert.match(release("--canary", "org_a", "--rehearsal").stderr, /on this computer only/);
  assert.match(release("--all", "--check").stderr, /Choose one/);
  assert.equal(release().status, 1);
});
