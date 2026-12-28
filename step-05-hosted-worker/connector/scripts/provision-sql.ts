// The SQL that gives one company an AP worker identity. Used by scripts/provision.ts and
// the tests, so what is tested is what an operator runs. Holds no secret: only its hash.
import { orgIdOf, type Company } from "../db/company-ids.ts";

export interface NewIdentity {
  clientId: string;
  clientSecret: string;
}
const names: Record<Company, string> = { "karachi-foods": "Karachi Foods", "lahore-traders": "Lahore Traders" };
const base64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const random = (length: number) => base64Url(crypto.getRandomValues(new Uint8Array(length)));

export async function provisionSql(company: Company, mcpUrl: string): Promise<{ statements: string[]; identity: NewIdentity }> {
  const org = orgIdOf(company);
  const identity = { clientId: `ap-worker-${company}-${random(6)}`, clientSecret: random(32) };
  // Better Auth stores the same hash for the clients it registers itself.
  const hash = base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity.clientSecret))));
  const now = new Date().toISOString();
  const text = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const json = (value: unknown) => text(JSON.stringify(value));
  return {
    identity,
    statements: [
      `insert into organization(id,name,slug,createdAt) values(${text(org)},${text(names[company])},${text(company)},${text(now)}) on conflict do nothing`,
      `insert into tenant(organizationId) values(${text(org)}) on conflict do nothing`,
      `insert into oauthClient(id,clientId,clientSecret,disabled,name,redirectUris,tokenEndpointAuthMethod,grantTypes,responseTypes,scopes,clientCredentialsScopes,createdAt,updatedAt) values(${text(crypto.randomUUID())},${text(identity.clientId)},${text(hash)},0,${text("AP worker, " + names[company])},'[]','client_secret_post',${json(["client_credentials"])},'[]',${json(["stockroom:ap.read"])},${json(["stockroom:ap.read"])},${text(now)},${text(now)})`,
      // Fails unless the server has started once: it writes its own resource row then.
      `insert into oauthClientResource(id,clientId,resourceId,createdAt) values(${text(crypto.randomUUID())},${text(identity.clientId)},${text(mcpUrl)},${text(now)})`,
      // One live identity per company: a new one retires the old ones.
      `update service_identity set disabled=1 where organizationId=${text(org)}`,
      `insert into service_identity(clientId,organizationId) values(${text(identity.clientId)},${text(org)})`,
    ],
  };
}
