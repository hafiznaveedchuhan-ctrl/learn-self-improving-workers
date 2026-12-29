import { DurableObject } from "cloudflare:workers";
import { checkSet, hashOf, KINDS, parseConfig, type Canary, type ConfigSet, type Kind, type LiveResources, type Resource, type Versions } from "./resources.ts";

/**
 * The agent, the environment and the policies: every version there ever was, the three that are live, and the three that
 * only the canary companies run. A release and a rollback only move these pointers, so each is one step.
 */
export class Registry extends DurableObject<Env> {
  list(): LiveResources {
    const live: LiveResources = {};
    for (const kind of KINDS) {
      const found = this.ctx.storage.kv.get<Resource>(kind);
      if (found) Object.assign(live, { [kind]: found });
    }
    return live;
  }

  canary(): Canary | null {
    return this.ctx.storage.kv.get<Canary>("canary") ?? null;
  }

  /** What this company's sessions run. "none" is a test of the network door, which has no company. */
  listFor(orgId: string): LiveResources {
    const canary = this.canary();
    return canary?.org_ids.includes(orgId) ? canary.resources : this.list();
  }

  /** `expected` is the version the caller saw. Undefined means that nothing changed. */
  async put(kind: Kind, value: unknown, expected: number): Promise<Resource | undefined> {
    const { config, hash } = await this.checked(kind, value);
    // While a canary is on, "live" and the canary would drift apart.
    if ((this.list()[kind]?.version ?? 0) !== expected || this.canary()) return undefined;
    const next = this.keep(kind, config, hash);
    this.ctx.storage.kv.put(kind, next);
    return next;
  }

  /** Keeps a version that nobody runs yet. The live one with the same content is that version already. */
  async add(kind: Kind, value: unknown): Promise<Resource> {
    const { config, hash } = await this.checked(kind, value);
    const [live, top] = [this.list()[kind], this.version(kind, this.top(kind))];
    return live?.hash === hash ? live : top?.hash === hash ? top : this.keep(kind, config, hash);
  }

  /** Gives these versions to the canary companies. Everybody else keeps what is live. Answers with the reason when it can't. */
  startCanary(orgIds: string[], versions: Versions): string | undefined {
    const resources = this.setOf(versions);
    if (typeof resources === "string") return resources;
    if (this.canary()) return "A canary is on already. Release it to all, or roll it back.";
    this.ctx.storage.kv.put("canary", { org_ids: orgIds, since: new Date().toISOString(), resources } satisfies Canary);
    return undefined;
  }

  /** The canary companies run what is live again. */
  endCanary(): void {
    this.ctx.storage.kv.delete("canary");
  }

  /** Makes these versions live for every company, and ends the canary. `expected` is what the caller saw live. Answers with the reason when it can't. */
  goLive(versions: Versions, expected: Partial<Versions>): string | undefined {
    const [resources, live] = [this.setOf(versions), this.list()];
    if (typeof resources === "string") return resources;
    if (KINDS.some((kind) => live[kind]?.version !== expected[kind])) return "What is live has changed since you looked.";
    for (const kind of KINDS) this.ctx.storage.kv.put(kind, resources[kind]);
    this.endCanary();
    return undefined;
  }

  private async checked(kind: Kind, value: unknown) {
    const config = parseConfig(kind, value);
    return { config, hash: await hashOf(config) };
  }
  private top(kind: Kind): number {
    return this.ctx.storage.kv.get<number>(`top:${kind}`) ?? 0;
  }
  private version(kind: Kind, version: number): Resource | undefined {
    return this.ctx.storage.kv.get<Resource>(`version:${kind}:${version}`);
  }
  private keep(kind: Kind, config: ConfigSet[Kind], hash: string): Resource {
    // After a rollback the live version is an old one, so a new number comes from the highest there ever was.
    const version = this.top(kind) + 1;
    const made: Resource = { id: this.version(kind, 1)?.id ?? `${kind}_${crypto.randomUUID()}`, version, hash, config };
    this.ctx.storage.kv.put(`version:${kind}:${version}`, made);
    this.ctx.storage.kv.put(`top:${kind}`, version);
    return made;
  }
  /** Three versions that are there and fit together, or why not. */
  private setOf(versions: Versions): Required<LiveResources> | string {
    const found = Object.fromEntries(KINDS.map((kind) => [kind, this.version(kind, versions[kind])])) as LiveResources;
    const { agent, environment, policies } = found;
    if (!agent || !environment || !policies) return "One of these versions does not exist.";
    try {
      checkSet({ agent: agent.config, environment: environment.config, policies: policies.config });
    } catch (error) {
      return (error as Error).message;
    }
    return { agent, environment, policies };
  }
}
