import { env } from "cloudflare:workers";
import { inDrill, strikesOf, wait } from "../../shared/src/faults.ts";
import { ModelCallError, type CallModel } from "./model.ts";

// The faults that a drill causes in this part (shared/src/faults.ts). Without a drill each function gives back what it got.

/** The model's service is overloaded, or says that we ask too often. */
export function modelFor(orgId: string, call: CallModel): CallModel {
  if (!inDrill(env.FAULTS)) return call;
  const strike = strikesOf(env.FAULTS);
  return async (request) => {
    if (await strike("api_overload", orgId, "model call")) throw new ModelCallError("The model answered HTTP 529: overloaded (a fault on purpose)", { retryable: true, status: 529, requestId: null });
    if (await strike("rate_limited", orgId, "model call")) throw new ModelCallError("The model answered HTTP 429: too many requests (a fault on purpose)", { retryable: true, status: 429, requestId: null, retryAfter: "3" });
    return call(request);
  };
}

/** The connector gets the request and never answers. */
export function lineTo(orgId: string): typeof fetch {
  const plain: typeof fetch = (input, init) => fetch(input, init);
  if (!inDrill(env.FAULTS)) return plain;
  const strike = strikesOf(env.FAULTS);
  return async (input, init) => {
    if (await strike("connector_timeout", orgId, "connector call")) {
      await wait(1);
      throw new DOMException("The connector did not answer in time (a fault on purpose)", "TimeoutError");
    }
    return plain(input, init);
  };
}
