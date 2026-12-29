import { DurableObject } from "cloudflare:workers";
import { hashOf, KINDS, parseConfig, type Kind, type LiveResources, type Resource } from "./resources.ts";

/** The live agent, environment and policies, with every earlier version kept. */
export class Registry extends DurableObject<Env> {
  list(): LiveResources {
    const live: LiveResources = {};
    for (const kind of KINDS) {
      const found = this.ctx.storage.kv.get<Resource>(kind);
      if (found) Object.assign(live, { [kind]: found });
    }
    return live;
  }

  /** `expected` is the version the caller saw. Undefined means that nothing changed. */
  async put(kind: Kind, value: unknown, expected: number): Promise<Resource | undefined> {
    const config = parseConfig(kind, value);
    const hash = await hashOf(config);
    const old = this.ctx.storage.kv.get<Resource>(kind);
    if ((old?.version ?? 0) !== expected) return undefined;
    const next: Resource = { id: old?.id ?? `${kind}_${crypto.randomUUID()}`, version: expected + 1, hash, config };
    this.ctx.storage.kv.put(kind, next);
    this.ctx.storage.kv.put(`version:${kind}:${next.version}`, next);
    return next;
  }
}
