import { Final } from "./again.ts";
import type { Emit } from "./events.ts";

/**
 * The sandbox's only way out. Everything a session's tools fetch goes through here, and
 * only the hosts in environment.yaml open. The model call is the host's own, like the
 * platform's in Managed Agents, and never uses this door.
 */
export function sandboxFetch(allowedHosts: readonly string[], emit: Emit, fetchFn: typeof fetch = (input, init) => fetch(input, init)): typeof fetch {
  const refuse = (host: string, why: string): never => {
    emit({ type: "network.refused", host, why });
    throw new Final(`The sandbox refused ${host}: ${why}.`);
  };
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const plain = url.protocol === "http:" && url.hostname === "localhost";
    if (url.protocol !== "https:" && !plain) refuse(url.host || url.protocol, "only https is open");
    if (!allowedHosts.includes(url.host)) refuse(url.host, "it is not on the allow list");
    // Followed by hand, an allowed host can't send the session to another one.
    const response = await fetchFn(input as RequestInfo, { ...init, redirect: "manual" });
    if (response.status >= 300 && response.status < 400 && response.headers.has("location")) refuse(url.host, "it answered with a redirect");
    return response;
  }) as typeof fetch;
}
