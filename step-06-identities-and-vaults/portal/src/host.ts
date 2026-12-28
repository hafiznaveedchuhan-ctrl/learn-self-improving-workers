import { env } from "cloudflare:workers";
import { z } from "zod";
import type { Who } from "./auth.ts";

// The portal's calls to the agent host, with the product's own identity. The key is used here and nowhere else.

export class HostError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function call(method: string, path: string, body?: unknown): Promise<unknown> {
  const response = await fetch(`${env.AGENT_HOST_URL}/v1/${path}`, {
    method,
    headers: { authorization: `Bearer ${env.OPERATOR_KEY}`, "content-type": "application/json" },
    ...(body !== undefined && { body: JSON.stringify(body) }),
    redirect: "manual",
    signal: AbortSignal.timeout(20_000),
  }).catch(() => undefined);
  if (!response) throw new HostError(503, "The agent host did not answer.");
  const reply: unknown = await response.json().catch(() => undefined);
  if (response.ok) return reply;
  const reason = z.object({ error: z.string() }).safeParse(reply);
  throw new HostError(response.status, reason.success ? reason.data.error : `The agent host answered HTTP ${response.status}.`);
}

export interface PersonCredential {
  access_token: string;
  expires_at: number;
  refresh_token: string;
}
const Id = z.object({ id: z.string().min(1) });

/** Puts a person's sign-in in their vault, or in a new one. Returns the vault's id. */
export async function storeSignIn(who: Who, credential: PersonCredential, endsAt: Date, oldVault?: string): Promise<string> {
  const vault = {
    org_id: who.orgId,
    owner: who.userId,
    ends_at: endsAt.toISOString(),
    credential: { type: "refresh_token", client_id: env.CONNECTOR_CLIENT_ID, client_secret: env.CONNECTOR_CLIENT_SECRET, ...credential },
  };
  if (oldVault) {
    try {
      return Id.parse(await call("PUT", `vaults/${oldVault}`, vault)).id;
    } catch (error) {
      if (!(error instanceof HostError && error.status === 404)) throw error;
    }
  }
  return Id.parse(await call("POST", "vaults", vault)).id;
}

const VaultInfo = z.object({ org_id: z.string(), owner: z.string(), ends_at: z.string(), ended: z.string().optional() });
/** True while the vault is this person's and its sign-in can still be used. */
export async function vaultWorks(who: Who, vaultId: string): Promise<boolean> {
  try {
    const info = VaultInfo.parse(await call("GET", `vaults/${vaultId}`));
    return info.org_id === who.orgId && info.owner === who.userId && !info.ended && Date.parse(info.ends_at) > Date.now();
  } catch (error) {
    if (error instanceof HostError && error.status === 404) return false;
    throw error;
  }
}

export async function startSession(who: Who, vaultId: string, trigger: string): Promise<string> {
  return Id.parse(await call("POST", "sessions", { org_id: who.orgId, company_name: who.company, vault_id: vaultId, trigger, stream: false })).id;
}

export async function answerSession(sessionId: string, answers: { approve: string[]; reject: string[]; because: string }): Promise<void> {
  await call("POST", `sessions/${sessionId}/answers`, { ...answers, stream: false });
}

export const Pending = z.array(z.object({ subject: z.string(), summary: z.string() }));
export type Pending = z.infer<typeof Pending>;
const spent = { dollars: z.number(), turns: z.number() };
const common = { seq: z.number(), time: z.string() };
/** Only the events and the fields that the portal shows. */
const Event = z.union([
  z.object({ ...common, type: z.literal("tool.completed"), name: z.string(), permission: z.string(), input: z.string(), error: z.string().optional() }),
  z.object({ ...common, type: z.literal("model.failed"), error: z.string() }),
  z.object({ ...common, type: z.literal("session.waiting"), pending: Pending, ...spent }),
  z.object({ ...common, type: z.literal("session.ended"), stop: z.object({ reason: z.string(), detail: z.string() }), accepted: z.boolean(), sign_in_again: z.boolean().default(false), problems: z.array(z.string()), answer: z.string(), ...spent }),
  z.object({ ...common, type: z.enum(["session.started", "model.completed", "network.refused"]) }),
]);
export type HostEvent = z.infer<typeof Event>;
const Session = z.object({ status: z.enum(["running", "waiting", "ended", "interrupted"]), events: z.array(Event) });
export type HostSession = z.infer<typeof Session>;

export const readSession = async (sessionId: string): Promise<HostSession> => Session.parse(await call("GET", `sessions/${sessionId}`));
