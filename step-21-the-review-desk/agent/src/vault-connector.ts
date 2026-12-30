import { exports } from "cloudflare:workers";
import { openConnector, type Connector } from "./connector.ts";
import { CredentialEnded } from "./vault.ts";

/** The company named by the token itself. The connector has already checked the token's signature. */
export function orgOf(token: string): string | undefined {
  try {
    const payload = token.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/");
    const { org_id } = JSON.parse(atob(payload)) as { org_id?: unknown };
    return typeof org_id === "string" ? org_id : undefined;
  } catch {
    return undefined;
  }
}

/** The only way from a vault to the connector. The token is read when a call needs it, and never leaves this path. */
export async function connectWithVault(vaultId: string, orgId: string, url: string, door: typeof fetch): Promise<Connector> {
  const vault = exports.Vault.getByName(vaultId);
  const token = async () => {
    const got = await vault.token(url);
    if (!got.ok) throw got.ended ? new CredentialEnded(`The stored sign-in can't be used: ${got.reason}. Sign in again.`) : new Error(`No token for the connector: ${got.reason}.`);
    return got.token;
  };
  // The token decides what is read, so the caller's company must be the token's own.
  if (orgOf(await token()) !== orgId) throw new Error("The stored sign-in belongs to another company.");
  return openConnector(url, token, door);
}
