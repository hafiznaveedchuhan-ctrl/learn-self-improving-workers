import { z } from "zod";
import { checkSet, hashOf, KINDS, type ConfigSet, type Kind, type LiveResources, type Resource } from "./resources.ts";

const Entry = z.strictObject({ id: z.string(), version: z.int().positive(), hash: z.string() });
const Entries = z.partialRecord(z.enum(KINDS), Entry);
/** What the last apply left behind: ids, versions and hashes, and never a key. */
export const Lock = z.strictObject({ host: z.string(), resources: Entries, /** A release that only these companies run. "resources" is still what everybody else runs. */ canary: z.strictObject({ org_ids: z.array(z.string()), since: z.iso.datetime(), resources: Entries }).optional() });
export type Lock = z.infer<typeof Lock>;

export interface HostApi {
  list(): Promise<LiveResources>;
  put(kind: Kind, config: unknown, expectedVersion: number): Promise<Resource>;
}

export interface Step {
  kind: Kind;
  action: "create" | "update" | "unchanged";
  expectedVersion: number;
  hash: string;
  lines: string[];
}

/** The lines that differ, as a reviewer reads them. */
function difference(before: unknown, after: unknown, path = ""): string[] {
  const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  if (isObject(before) && isObject(after)) {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap((key) => difference(before[key], after[key], path ? `${path}.${key}` : key));
  }
  if (typeof before === "string" && typeof after === "string" && (before + after).includes("\n")) {
    const [old, now] = [before.split("\n"), after.split("\n")];
    return [...old.filter((l) => !now.includes(l)).map((l) => `  - ${path}: ${l}`), ...now.filter((l) => !old.includes(l)).map((l) => `  + ${path}: ${l}`)];
  }
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  return [...(before === undefined ? [] : [`  - ${path}: ${JSON.stringify(before)}`]), ...(after === undefined ? [] : [`  + ${path}: ${JSON.stringify(after)}`])];
}

/** Every way in which the live resources are not what the last apply left. */
export async function outsideChanges(lock: Lock, live: LiveResources): Promise<string[]> {
  const found: string[] = [];
  for (const kind of KINDS) {
    const [locked, now] = [lock.resources[kind], live[kind]];
    if (!locked && now) found.push(`${kind}: ${now.id} is live, but the lock file does not know it`);
    else if (locked && !now) found.push(`${kind}: ${locked.id} is in the lock file, but it is not live`);
    else if (locked && now && (locked.id !== now.id || locked.version !== now.version || locked.hash !== (await hashOf(now.config))))
      found.push(`${kind}: the lock file has version ${locked.version} of ${locked.id}, but version ${now.version} of ${now.id} is live`);
  }
  return found;
}

export async function planChanges(files: ConfigSet, lock: Lock, live: LiveResources): Promise<Step[]> {
  checkSet(files);
  const outside = await outsideChanges(lock, live);
  if (outside.length > 0) {
    throw new Error(`Refused: something changed outside the files.\n${outside.map((o) => `- ${o}`).join("\n")}\nFind out who changed it. Then bring the change into the files, or restore the lock file from git.`);
  }
  const steps: Step[] = [];
  for (const kind of KINDS) {
    const now = live[kind];
    const hash = await hashOf(files[kind]);
    const action = !now ? "create" : now.hash === hash ? "unchanged" : "update";
    steps.push({ kind, action, expectedVersion: now?.version ?? 0, hash, lines: action === "unchanged" ? [] : difference(now?.config ?? {}, files[kind]) });
  }
  return steps;
}

export const describePlan = (steps: Step[]): string =>
  steps.map(({ kind, action, expectedVersion, lines }) => [`${kind}: ${action}${action === "update" ? ` (a new version, after ${expectedVersion})` : ""}`, ...lines].join("\n")).join("\n");

/** Applies a plan. The lock is saved after every step, so a failure in the middle leaves it true. */
export async function applyChanges(steps: Step[], files: ConfigSet, lock: Lock, api: HostApi, saveLock: (lock: Lock) => void): Promise<Lock> {
  let current = lock;
  for (const { kind, action, expectedVersion, hash } of steps) {
    if (action === "unchanged") continue;
    const made = await api.put(kind, files[kind], expectedVersion);
    if (made.hash !== hash) throw new Error(`The host stored another ${kind} than the file holds.`);
    current = { ...current, resources: { ...current.resources, [kind]: { id: made.id, version: made.version, hash: made.hash } } };
    saveLock(current);
  }
  return current;
}
