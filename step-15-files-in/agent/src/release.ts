import { outsideChanges, type HostApi, type Lock } from "./apply.ts";
import { checkSet, KINDS, type Canary, type ConfigSet, type Kind, type LiveResources, type Resource, type Versions } from "./resources.ts";

// A release in steps: some companies first, then all. Going back is one step at every moment. Whether a set may be
// released at all is decided before this, by evals/scripts/release.ts.

export interface ReleaseApi extends HostApi {
  add(kind: Kind, config: unknown): Promise<Resource>;
  canary(): Promise<Canary | null>;
  startCanary(orgIds: string[], versions: Versions): Promise<Canary>;
  endCanary(): Promise<void>;
  goLive(versions: Versions, expected: Partial<Versions>): Promise<void>;
}

type Entries = Lock["resources"];
const entryOf = ({ id, version, hash }: Resource) => ({ id, version, hash });
const entriesOf = (resources: LiveResources): Entries => Object.fromEntries(KINDS.flatMap((kind) => (resources[kind] ? [[kind, entryOf(resources[kind])]] : [])));
const versionsOf = (resources: Entries | LiveResources): Partial<Versions> => Object.fromEntries(KINDS.flatMap((kind) => (resources[kind] ? [[kind, resources[kind].version]] : [])));
const isWhole = (versions: Partial<Versions>): versions is Versions => KINDS.every((kind) => versions[kind] !== undefined);
const same = (a: Entries | LiveResources, b: Entries | LiveResources) => KINDS.every((kind) => a[kind]?.id === b[kind]?.id && a[kind]?.version === b[kind]?.version);

/** Throws when the host does not hold exactly what the lock file says. */
async function mustMatch(lock: Lock, api: ReleaseApi): Promise<void> {
  const outside = await outsideChanges(lock, await api.list());
  const canary = await api.canary();
  if (Boolean(canary) !== Boolean(lock.canary) || (canary && !same(canary.resources, lock.canary!.resources))) outside.push(canary ? "a canary is on that the lock file does not know" : "the lock file has a canary, and the host has none");
  if (outside.length > 0) throw new Error(`Refused: something changed outside the files.\n${outside.map((o) => `- ${o}`).join("\n")}`);
}

/** The first step: these companies run the new set, and nobody else does. */
export async function startCanary(files: ConfigSet, orgIds: string[], lock: Lock, api: ReleaseApi): Promise<Lock> {
  checkSet(files);
  if (lock.canary) throw new Error("Refused: a canary is on already. Release it to all, or roll it back.");
  await mustMatch(lock, api);
  const added: LiveResources = {};
  for (const kind of KINDS) Object.assign(added, { [kind]: await api.add(kind, files[kind]) });
  if (same(added, lock.resources)) throw new Error("There is nothing to release: this set is live already.");
  const { org_ids, since, resources } = await api.startCanary(orgIds, versionsOf(added) as Versions);
  return { ...lock, canary: { org_ids, since, resources: entriesOf(resources) } };
}

/** The last step: every company runs what the canary ran. `previous` is what a rollback goes back to. */
export async function releaseToAll(lock: Lock, api: ReleaseApi): Promise<{ lock: Lock; previous: Lock | undefined }> {
  if (!lock.canary) throw new Error("Refused: no canary has run this release.");
  const { canary, ...previous } = lock;
  const versions = versionsOf(canary.resources) as Versions;
  // A first try may have changed the host and then lost its answer.
  if (!same(await api.list(), canary.resources)) {
    await mustMatch(lock, api);
    await api.goLive(versions, versionsOf(lock.resources));
  }
  return { lock: { host: lock.host, resources: canary.resources }, previous: isWhole(versionsOf(lock.resources)) ? previous : undefined };
}

/** One step back. With a canary on, its companies run again what everybody else runs. Without one, every company runs the last release again. */
export async function rollBack(lock: Lock, previous: Lock | undefined, api: ReleaseApi): Promise<{ lock: Lock; previous: Lock | undefined; did: "canary ended" | "last release restored" }> {
  const { canary, ...rest } = lock;
  if (canary || (await api.canary())) {
    await api.endCanary();
    return { lock: rest, previous, did: "canary ended" };
  }
  const versions = previous && versionsOf(previous.resources);
  if (!previous || !versions || !isWhole(versions)) throw new Error("There is no earlier release to go back to.");
  // Whatever is live now, also when somebody changed it by hand: a rollback must work on a bad day.
  await api.goLive(versions, versionsOf(await api.list()));
  return { lock: previous, previous: undefined, did: "last release restored" };
}
