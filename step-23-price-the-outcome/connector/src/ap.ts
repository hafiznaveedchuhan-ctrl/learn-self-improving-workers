import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { requireScopes } from "@modelcontextprotocol/server";
import { z } from "zod";
import { AP_TOOLS, apTools, descriptionOf, type ApTool } from "./ap-tools.ts";
import { requireIdentity } from "./identity";
import { Problem } from "./rules";
import { AP_READ } from "./scopes";
import { forTenant } from "./tenant";
import { withSpan } from "./tracing";

export function registerApTools(server: McpServer) {
  for (const name of AP_TOOLS) {
    const t = apTools[name] as ApTool<z.ZodRawShape, z.ZodRawShape>;
    server.registerTool(
      name,
      {
        title: name.replaceAll("_", " ").replace(/^./, (c) => c.toUpperCase()),
        description: descriptionOf(name),
        inputSchema: z.strictObject(t.input),
        outputSchema: z.object(t.output),
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
        scopeChallenge: requireScopes(AP_READ),
      },
      async (args: Record<string, unknown>, ctx: ServerContext) => {
        const who = requireIdentity(ctx);
        return withSpan("ap." + name, { requestId: who.requestId }, async () => {
          const started = Date.now();
          let outcome = "error";
          try {
            const structuredContent = await forTenant(who, (q) =>
              t.read(q, args),
            );
            outcome = "success";
            return {
              structuredContent,
              content: [
                { type: "text" as const, text: JSON.stringify(structuredContent) },
              ],
            };
          } catch (e) {
            const known = e instanceof Problem;
            if (known) outcome = "refused";
            return {
              isError: true,
              content: [
                {
                  type: "text" as const,
                  text: known
                    ? e.message
                    : "The records could not be read. Try again once; if it fails again, report it.",
                },
              ],
            };
          } finally {
            console.log(
              JSON.stringify({
                tenant: "org:" + who.orgId,
                actor: who.userId,
                requestId: who.requestId,
                tool: name,
                outcome,
                ms: Date.now() - started,
              }),
            );
          }
        });
      },
    );
  }
}

export { AP_TOOLS } from "./ap-tools.ts";
