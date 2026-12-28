import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { Lock, type HostApi } from "../src/apply.ts";
import { parseConfig, type ConfigSet, type Kind } from "../src/resources.ts";

export const ROOT = join(import.meta.dirname, "..");

export function readFiles(): ConfigSet {
  const read = <K extends Kind>(kind: K) => parseConfig(kind, parse(readFileSync(join(ROOT, `${kind}.yaml`), "utf8")));
  return { agent: read("agent"), environment: read("environment"), policies: read("policies") };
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

export const apiOf = (host: Host): HostApi => ({
  list: async () => (await host.call("GET", "resources")).json() as ReturnType<HostApi["list"]>,
  put: async (kind, config, expected_version) => (await host.call("PUT", `resources/${kind}`, { config, expected_version })).json() as ReturnType<HostApi["put"]>,
});

const lockFile = (host: Host) => join(ROOT, new URL(host.url).hostname === "localhost" ? "agent.local.lock.json" : "agent.lock.json");
export function readLock(host: Host): Lock {
  const file = lockFile(host);
  if (!existsSync(file)) return { host: host.url, resources: {} };
  const lock = Lock.parse(JSON.parse(readFileSync(file, "utf8")));
  if (lock.host !== host.url) throw new Error(`The lock file belongs to ${lock.host}, not to ${host.url}.`);
  return lock;
}
export const writeLock = (host: Host, lock: Lock) => writeFileSync(lockFile(host), JSON.stringify(lock, null, 2) + "\n");
