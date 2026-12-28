import { z } from "zod";
import type { Who } from "./auth.ts";
import { CONNECT_MINUTES, CONNECT_SCOPE, STORED_SIGN_IN_DAYS } from "./config.ts";
import { storeSignIn } from "./host.ts";
import { rememberVault, vaultOf } from "./runs.ts";

// A person gives the worker their own sign-in at the connector: OAuth with PKCE. The tokens go from
// the connector through this Worker into their vault. They are never stored here or sent to the browser.

const COOKIE = "portal_connect";
const base64Url = (bytes: Uint8Array) => bytes.toBase64({ alphabet: "base64url", omitPadding: true });
const random = () => base64Url(crypto.getRandomValues(new Uint8Array(32)));
const utf8 = (text: string) => new TextEncoder().encode(text);

const State = z.strictObject({ state: z.string(), verifier: z.string(), userId: z.string(), orgId: z.string(), until: z.number() });
const hmacKey = (env: Env) => {
  if (!(env.CONNECT_STATE_KEY?.length >= 32)) throw new Error("CONNECT_STATE_KEY is missing or too short.");
  return crypto.subtle.importKey("raw", utf8(env.CONNECT_STATE_KEY), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
};
async function seal(env: Env, state: z.infer<typeof State>): Promise<string> {
  const body = base64Url(utf8(JSON.stringify(state)));
  return `${body}.${base64Url(new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(env), utf8(body))))}`;
}
async function unseal(env: Env, request: Request): Promise<z.infer<typeof State> | undefined> {
  const value = request.headers.get("cookie")?.split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  const [body, signature] = value?.split(".") ?? [];
  if (!body || !signature) return undefined;
  try {
    const fromUrl = (text: string) => Uint8Array.fromBase64(text, { alphabet: "base64url" });
    if (!(await crypto.subtle.verify("HMAC", await hmacKey(env), fromUrl(signature), utf8(body)))) return undefined;
    return State.parse(JSON.parse(new TextDecoder().decode(fromUrl(body))));
  } catch {
    return undefined;
  }
}
const cookie = (env: Env, value: string, seconds: number) =>
  `${COOKIE}=${value}; Path=/connect; Max-Age=${seconds}; HttpOnly; SameSite=Lax${env.PORTAL_URL.startsWith("https:") ? "; Secure" : ""}`;
export const forgetConnect = (env: Env) => cookie(env, "", 0);

const callbackUrl = (env: Env) => `${env.PORTAL_URL}/connect/callback`;
const mcpUrl = (env: Env) => `${env.CONNECTOR_ORIGIN}/mcp`;

export async function beginConnect(env: Env, who: Who): Promise<Response> {
  const [state, verifier] = [random(), random()];
  const challenge = base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", utf8(verifier))));
  const query = new URLSearchParams({
    response_type: "code",
    client_id: env.CONNECTOR_CLIENT_ID,
    redirect_uri: callbackUrl(env),
    scope: CONNECT_SCOPE,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: mcpUrl(env),
    // Always ask who it is: the browser may still be signed in at the connector as somebody else.
    prompt: "login",
  });
  const sealed = await seal(env, { state, verifier, userId: who.userId, orgId: who.orgId, until: Date.now() + CONNECT_MINUTES * 60_000 });
  return new Response(null, { status: 303, headers: { location: `${env.CONNECTOR_ORIGIN}/api/auth/oauth2/authorize?${query}`, "set-cookie": cookie(env, sealed, CONNECT_MINUTES * 60) } });
}

const Tokens = z.object({ access_token: z.string().min(1), refresh_token: z.string().min(1), expires_in: z.number().positive() });
const Claims = z.object({ sub: z.string(), org_id: z.string() });
/** Read, not verified: the token has just come from the connector itself, over the portal's own request. */
const claimsOf = (token: string) => Claims.parse(JSON.parse(new TextDecoder().decode(Uint8Array.fromBase64(token.split(".")[1] ?? "", { alphabet: "base64url" }))));

/** Returns what went wrong, in words for the person, or undefined when their sign-in is stored. */
export async function finishConnect(env: Env, request: Request, who: Who): Promise<string | undefined> {
  const query = new URL(request.url).searchParams;
  const begun = await unseal(env, request);
  const [code, state, issuer] = [query.get("code"), query.get("state"), query.get("iss")];
  if (!begun || begun.until < Date.now() || state !== begun.state || (issuer !== null && issuer !== `${env.CONNECTOR_ORIGIN}/api/auth`)) return "This sign-in is too old, or it was not started here.";
  if (begun.userId !== who.userId || begun.orgId !== who.orgId) return "This sign-in was started by somebody else.";
  if (!code) return "The access was not allowed.";
  const response = await fetch(`${env.CONNECTOR_ORIGIN}/api/auth/oauth2/token`, {
    method: "POST",
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: callbackUrl(env), client_id: env.CONNECTOR_CLIENT_ID, client_secret: env.CONNECTOR_CLIENT_SECRET, code_verifier: begun.verifier, resource: mcpUrl(env) }),
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  }).catch(() => undefined);
  if (!response?.ok) return "The connector did not finish the sign-in.";
  const tokens = Tokens.safeParse(await response.json().catch(() => undefined));
  if (!tokens.success) return "The connector gave no sign-in that can be renewed.";
  const { access_token, refresh_token, expires_in } = tokens.data;
  let claims: z.infer<typeof Claims>;
  try {
    claims = claimsOf(access_token);
  } catch {
    return "The connector's sign-in names no person and company.";
  }
  // The vault gets this person's sign-in at this company, or nothing.
  if (claims.sub !== who.userId || claims.org_id !== who.orgId) return `You signed in there as somebody else. Use the same account as here: ${who.name}.`;
  const endsAt = new Date(Date.now() + STORED_SIGN_IN_DAYS * 86_400_000);
  const old = await vaultOf(who);
  const vaultId = await storeSignIn(who, { access_token, refresh_token, expires_at: Date.now() + expires_in * 1000 }, endsAt, old?.vault_id);
  await rememberVault(who, vaultId, endsAt);
  return undefined;
}
