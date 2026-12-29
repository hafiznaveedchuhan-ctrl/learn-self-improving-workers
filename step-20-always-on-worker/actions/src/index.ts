import { accountingApi } from "./accounting.ts";
import { BadRequest, depsOf, problem, route } from "./api.ts";
import { deliverAll } from "./dispatcher.ts";
import { carryOutApproved, NotAllowed } from "./lifecycle.ts";

// Only the default export stands here: the type Env is made from this file's exports, so code that uses Env lives in api.ts.

export default {
  async fetch(request, env, ctx): Promise<Response> {
    try {
      return await route(request, env, ctx);
    } catch (error) {
      if (error instanceof BadRequest) return problem(400, error.message);
      if (error instanceof NotAllowed) return problem(403, error.message);
      console.error(JSON.stringify({ failed: new URL(request.url).pathname, error: error instanceof Error ? error.message : "unknown" }));
      return problem(500, "The action layer could not do this. Nothing was done twice, and asking again is safe.");
    }
  },
  async scheduled(_event, env): Promise<void> {
    const deps = depsOf(env);
    await carryOutApproved(deps);
    await deliverAll(deps, accountingApi(env.ACCOUNTING_URL, env.ACCOUNTING_KEY));
  },
} satisfies ExportedHandler<Env>;
