import { z } from "zod";
import type { Company } from "../src/companies.ts";

/** Where the connector is, and the worker's own sign-in for one company. */
export interface ConnectorSettings {
  url: string;
  clientId: string;
  clientSecret: string;
}

/** Reads one company's sign-in. The other company's is never touched. */
export function connectorSettings(env: Record<string, string | undefined>, company: Company): ConnectorSettings {
  const prefix = `AP_WORKER_${company.replaceAll("-", "_").toUpperCase()}`;
  const need = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`${name} is missing. Start the connector with "npm run dev:local" in connector/, or run "npm run provision" there.`);
    return value;
  };
  const url = need("CONNECTOR_URL");
  const { protocol, hostname } = new URL(url);
  if (protocol !== "https:" && hostname !== "localhost") throw new Error("CONNECTOR_URL must use https.");
  return { url, clientId: need(`${prefix}_ID`), clientSecret: need(`${prefix}_SECRET`) };
}

const TokenReply = z.object({ access_token: z.string().min(1), expires_in: z.number() });

/** Trades the worker's id and secret for a short-lived token that belongs to one company. */
export async function getToken(settings: ConnectorSettings, fetchFn: typeof fetch = fetch): Promise<string> {
  const response = await fetchFn(new URL("/api/auth/oauth2/token", settings.url), {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "client_credentials",
      client_id: settings.clientId,
      client_secret: settings.clientSecret,
      resource: settings.url,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  // The reply's body can echo what was sent, so only the status is shown.
  if (!response.ok) throw new Error(`The connector refused the worker's sign-in (HTTP ${response.status}).`);
  return TokenReply.parse(await response.json()).access_token;
}
