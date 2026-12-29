import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { parse } from "yaml";
import { z } from "zod";
import { Lock } from "../src/apply.ts";
import { plain, whyNotLive } from "../src/instructions.ts";
import { PartModel } from "../src/models.ts";
import type { ReleaseApi } from "../src/release.ts";
import { parseConfig, type ConfigSet, type Kind } from "../src/resources.ts";

export const ROOT = join(import.meta.dirname, "..");

/** The texts, by the field of the agent that holds them. Each has its own changelog. */
export const PROMPTS = {
  instructions: { file: "instructions.md", changelog: "CHANGELOG.md" },
  month_end_instructions: { file: "month-end.md", changelog: "CHANGELOG-month-end.md" },
  exceptions_instructions: { file: "exceptions.md", changelog: "CHANGELOG-exceptions.md" },
  investigator_instructions: { file: "investigator.md", changelog: "CHANGELOG-investigator.md" },
  reader_instructions: { file: "reader.md", changelog: "CHANGELOG-reader.md" },
  dreamer_instructions: { file: "dreamer.md", changelog: "CHANGELOG-dreamer.md" },
} as const;
export const INSTRUCTIONS_FILE = join(ROOT, "prompts", PROMPTS.instructions.file);
export const readPrompt = (file: string) => plain(readFileSync(join(ROOT, "prompts", file), "utf8"));
/** A text as one commit has it. Undefined when it has none. */
export function committedInstructions(ref = "HEAD", file: string = PROMPTS.instructions.file): string | undefined {
  if (ref.startsWith("-")) throw new Error("A commit does not start with a dash.");
  try {
    return execFileSync("git", ["show", `${ref}:./prompts/${file}`], { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  } catch {
    return undefined;
  }
}

/** The other files that decide what the worker does and what it may spend. */
const CONFIG = ["agent.yaml", "models.yaml", "environment.yaml", "policies.yaml", "prices.json"];
/** Which of them are not as git has them. Outside a repository nobody can know, so git's error is not caught. */
export function uncommitted(root = ROOT, files = CONFIG): string[] {
  const status = execFileSync("git", ["status", "--porcelain", "--untracked-files=all", "--ignored", "--", ...files], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  return status.split("\n").filter(Boolean).map((line) => line.slice(3).split("/").at(-1)!.replaceAll('"', ""));
}
/** Why these files are not a reviewed set. "apply" and a release both ask this first, and an empty list means that they may go on. */
export async function whyNotReviewed(files: ConfigSet): Promise<string[]> {
  const texts = Object.entries(PROMPTS).map(([field, { file, changelog }]) => whyNotLive(files.agent[field as keyof typeof PROMPTS], committedInstructions("HEAD", file), readPrompt(changelog), file, changelog));
  return [...(await Promise.all(texts)).filter((why) => why !== undefined), ...uncommitted().map((file) => `${file} is not the committed file. Commit it first, so that what runs is what was reviewed.`)];
}

/** Without a terminal the answer is no, unless --yes was given. */
export async function saysYes(question: string, yes: boolean): Promise<boolean> {
  if (yes) return true;
  if (!process.stdin.isTTY) return false;
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const said = await terminal.question(`${question} Type "yes": `);
  terminal.close();
  return said.trim() === "yes";
}

const Models = z.strictObject({ triage: PartModel, investigator: PartModel, reader: PartModel, dreamer: PartModel, judge: PartModel });
export const MODELS_FILE = join(ROOT, "models.yaml");
/** The model for each part. The host gets the first four, and the evals run the judge. */
export function readModels(): z.infer<typeof Models> {
  const parsed = Models.safeParse(parse(readFileSync(MODELS_FILE, "utf8")));
  if (!parsed.success) throw new Error(`models.yaml: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

export function readFiles(): ConfigSet {
  const read = <K extends Kind>(kind: K) => parseConfig(kind, parse(readFileSync(join(ROOT, `${kind}.yaml`), "utf8")));
  const yaml = parse(readFileSync(join(ROOT, "agent.yaml"), "utf8")) as Record<string, unknown>;
  for (const [field, { file }] of Object.entries(PROMPTS)) if (field in yaml) throw new Error(`The ${field} live in prompts/${file}, not in agent.yaml.`);
  if ("models" in yaml) throw new Error("The models live in models.yaml, not in agent.yaml.");
  const { judge: _, ...models } = readModels();
  const texts = Object.fromEntries(Object.entries(PROMPTS).map(([field, { file }]) => [field, readPrompt(file)]));
  return { agent: parseConfig("agent", { ...yaml, ...texts, models }), environment: read("environment"), policies: read("policies") };
}

export interface Host {
  url: string;
  call(method: string, path: string, body?: unknown): Promise<Response>;
}

/** The host's address and the operator's key come from .env.host, or from the shell. */
export function hostFrom(env: Record<string, string | undefined>): Host {
  const { AGENT_HOST_URL: url, OPERATOR_KEY: key } = env;
  if (!url || !key) throw new Error('AGENT_HOST_URL and OPERATOR_KEY are missing. "npm run dev" writes them to .env.host for the local host.');
  const { protocol, hostname, origin } = new URL(url);
  if (protocol !== "https:" && hostname !== "localhost") throw new Error("AGENT_HOST_URL must use https.");
  return {
    url: origin,
    async call(method, path, body) {
      const response = await fetch(`${origin}/v1/${path}`, {
        method,
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      if (response.ok) return response;
      const { error } = (await response.json().catch(() => ({}))) as { error?: string };
      throw new Error(`The host answered HTTP ${response.status}: ${error ?? "no reason given"}`);
    },
  };
}

type Reply<K extends keyof ReleaseApi> = ReturnType<ReleaseApi[K]>;
export const apiOf = (host: Host): ReleaseApi => ({
  list: async () => (await host.call("GET", "resources")).json() as Reply<"list">,
  put: async (kind, config, expected_version) => (await host.call("PUT", `resources/${kind}`, { config, expected_version })).json() as Reply<"put">,
  add: async (kind, config) => (await host.call("POST", `versions/${kind}`, { config })).json() as Reply<"add">,
  canary: async () => (await host.call("GET", "canary")).json() as Reply<"canary">,
  startCanary: async (org_ids, versions) => (await host.call("PUT", "canary", { org_ids, versions })).json() as Reply<"startCanary">,
  endCanary: async () => void (await host.call("DELETE", "canary")),
  goLive: async (versions, expected) => void (await host.call("PUT", "live", { versions, expected })),
});

export const isLocal = (host: Host) => new URL(host.url).hostname === "localhost";
/** "previous" is the lock file of the last release, which a rollback puts back. */
const lockFile = (host: Host, previous = false) => join(ROOT, `agent${previous ? ".previous" : ""}${isLocal(host) ? ".local" : ""}.lock.json`);
export const readLock = (host: Host): Lock => read(host, lockFile(host)) ?? { host: host.url, resources: {} };
export const readPrevious = (host: Host): Lock | undefined => read(host, lockFile(host, true));
function read(host: Host, file: string): Lock | undefined {
  if (!existsSync(file)) return undefined;
  const lock = Lock.parse(JSON.parse(readFileSync(file, "utf8")));
  if (lock.host !== host.url) throw new Error(`The lock file belongs to ${lock.host}, not to ${host.url}.`);
  return lock;
}
const write = (file: string, lock: Lock) => writeFileSync(file, JSON.stringify(lock, null, 2) + "\n");
export const writeLock = (host: Host, lock: Lock) => write(lockFile(host), lock);
export function writePrevious(host: Host, lock: Lock | undefined): void {
  if (lock) write(lockFile(host, true), lock);
  else rmSync(lockFile(host, true), { force: true });
}
