// The SQL that gives a company its worker identity and its people, and the portal its
// sign-in client. Used by scripts/provision.ts and
// the tests, so what is tested is what an operator runs. The SQL holds hashes, never a secret.
import { hashPassword } from "better-auth/crypto";
import { titleOf, userIdOf, type CompanyFile } from "../../shared/src/company-file.ts";
import { orgIdOf, STOCKROOM, type Company } from "../db/company-ids.ts";

export interface NewIdentity {
  clientId: string;
  clientSecret: string;
}
const base64Url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const random = (length: number) => base64Url(crypto.getRandomValues(new Uint8Array(length)));

const text = (value: string) => `'${value.replaceAll("'", "''")}'`;
const json = (value: unknown) => text(JSON.stringify(value));
/** Better Auth stores the same hash for the clients it registers itself. */
const hashOf = async (secret: string) => base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret))));

const companySql = (company: Company, name: string) => [
  `insert into organization(id,name,slug,createdAt) values(${text(orgIdOf(company))},${text(name)},${text(company)},${text(new Date().toISOString())}) on conflict do nothing`,
  `insert into tenant(organizationId) values(${text(orgIdOf(company))}) on conflict do nothing`,
];

export async function provisionSql(company: Company, mcpUrl: string, name = titleOf(company)): Promise<{ statements: string[]; identity: NewIdentity }> {
  const org = orgIdOf(company);
  const identity = { clientId: `ap-worker-${company}-${random(6)}`, clientSecret: random(32) };
  const hash = await hashOf(identity.clientSecret);
  const now = new Date().toISOString();
  return {
    identity,
    statements: [
      ...companySql(company, name),
      `insert into oauthClient(id,clientId,clientSecret,disabled,name,redirectUris,tokenEndpointAuthMethod,grantTypes,responseTypes,scopes,clientCredentialsScopes,metadata,createdAt,updatedAt) values(${text(crypto.randomUUID())},${text(identity.clientId)},${text(hash)},0,${text("AP worker, " + name)},'[]','client_secret_post',${json(["client_credentials"])},'[]',${json(["stockroom:ap.read"])},${json(["stockroom:ap.read"])},${json({ org_id: org })},${text(now)},${text(now)})`,
      // Fails unless the server has started once: it writes its own resource row then.
      `insert into oauthClientResource(id,clientId,resourceId,createdAt) values(${text(crypto.randomUUID())},${text(identity.clientId)},${text(mcpUrl)},${text(now)})`,
      // One live identity per company: a new one retires the old ones.
      `update service_identity set disabled=1 where organizationId=${text(org)}`,
      `insert into service_identity(clientId,organizationId) values(${text(identity.clientId)},${text(org)})`,
    ],
  };
}

/** What the portal may ask for: who the person is, a refresh token, and their company's supplier documents. */
export const PORTAL_SCOPE = "openid offline_access stockroom:ap.read";

/** The portal's own OAuth client. It can sign nobody in by itself: a person must consent first. */
export async function portalClientSql(portalUrl: string, mcpUrl: string): Promise<{ statements: string[]; identity: NewIdentity }> {
  const identity = { clientId: `stockroom-portal-${random(6)}`, clientSecret: random(32) };
  const now = text(new Date().toISOString());
  const scopes = json(PORTAL_SCOPE.split(" "));
  return {
    identity,
    statements: [
      "update oauthClient set disabled=1 where clientId like 'stockroom-portal-%'",
      `insert into oauthClient(id,clientId,clientSecret,disabled,name,redirectUris,tokenEndpointAuthMethod,grantTypes,responseTypes,scopes,createdAt,updatedAt) values(${text(crypto.randomUUID())},${text(identity.clientId)},${text(await hashOf(identity.clientSecret))},0,'Stockroom portal',${json([portalUrl + "/connect/callback"])},'client_secret_post',${json(["authorization_code", "refresh_token"])},${json(["code"])},${scopes},${now},${now})`,
      `insert into oauthClientResource(id,clientId,resourceId,createdAt) values(${text(crypto.randomUUID())},${text(identity.clientId)},${text(mcpUrl)},${now})`,
    ],
  };
}

export interface Person {
  id: string;
  name: string;
  email: string;
  /** Undefined for somebody who has a sign-in already: it stays as it is. */
  password?: string;
  company: Company | typeof STOCKROOM;
  role: "member" | "admin" | "owner" | "reviewer" | "operator";
}
/** The two people of a made-up company. "member" is the AP clerk and "admin" the AP manager. */
export const peopleOf = (company: Company): Person[] =>
  (["member", "admin"] as const).map((role) => {
    const job = role === "member" ? "clerk" : "manager";
    return { id: `user_${company}_${job}`, name: `${titleOf(company)} ${job}`, email: `${job}@${company}.example`, password: random(12), company, role };
  });

/** The one person who answers for the shared layer of the memory. */
export const stockroomOwner = (): Person => ({ id: "user_stockroom_owner", name: "Stockroom owner", email: "owner@stockroom.example", password: random(12), company: STOCKROOM, role: "owner" });
/** Stockroom's review desk. A reviewer is no member of any company, and reads one queued case at a time. */
export const stockroomReviewer = (): Person => ({ id: "user_stockroom_reviewer", name: "Stockroom reviewer", email: "reviewer@stockroom.example", password: random(12), company: STOCKROOM, role: "reviewer" });
/** The person on duty for the service. An operator is no member of any company, and sees no document of one. */
export const stockroomOperator = (): Person => ({ id: "user_stockroom_operator", name: "Stockroom operator", email: "operator@stockroom.example", password: random(12), company: STOCKROOM, role: "operator" });

export async function personSql(person: Person, companyName = titleOf(person.company)): Promise<string[]> {
  const now = text(new Date().toISOString());
  const { company } = person;
  const [id, org] = [text(person.id), text(company === STOCKROOM ? STOCKROOM : orgIdOf(company))];
  return [
    // No tenant row for Stockroom, so the connector and the action layer refuse its people everywhere.
    ...(company === STOCKROOM ? [`insert into organization(id,name,slug,createdAt) values(${org},'Stockroom',${org},${now}) on conflict do nothing`] : companySql(company, companyName)),
    `insert into user(id,name,email,emailVerified,createdAt,updatedAt) values(${id},${text(person.name)},${text(person.email)},1,${now},${now}) on conflict do nothing`,
    ...(person.password === undefined ? [] : [
      `delete from account where userId=${id} and providerId='credential'`,
      `insert into account(id,accountId,providerId,userId,password,createdAt,updatedAt) values(${text(crypto.randomUUID())},${id},'credential',${id},${text(await hashPassword(person.password))},${now},${now})`,
    ]),
    `delete from member where userId=${id} and organizationId=${org}`,
    `insert into member(id,organizationId,userId,role,createdAt) values(${text(crypto.randomUUID())},${org},${id},${text(person.role)},${now})`,
  ];
}

/** One question to the sign-in database. */
export type AskD1 = (sql: string) => Promise<Record<string, unknown>[]>;
const MEMBER_ROLE = { clerk: "member", manager: "admin", owner: "owner" } as const;
/**
 * The people of a company from its file. Safe to run again: who has a sign-in keeps the password, and the roles become the
 * ones of the file. Somebody who is no longer in the file is not removed: leaving is a decision of its own.
 */
export async function peopleFromFile(file: CompanyFile, ask: AskD1): Promise<{ statements: string[]; added: Person[] }> {
  const org = text(orgIdOf(file.company));
  const [there] = await ask(`select name from organization where id=${org}`);
  if (there && there.name !== file.name) throw new Error(`There is another company with this short name: ${String(there.name)}. Nothing was changed.`);
  const ids = file.people.map((p) => userIdOf(file.company, p.email));
  const list = (values: string[]) => values.map(text).join(",");
  const taken = await ask(`select email from user where email in (${list(file.people.map((p) => p.email))}) and id not in (${list(ids)})`);
  if (taken.length > 0) throw new Error(`Somebody else signs in with ${taken.map((t) => String(t.email)).join(" and ")} already. Nothing was changed.`);
  const known = new Set((await ask(`select userId from account where providerId='credential' and userId in (${list(ids)})`)).map((a) => a.userId));
  const people = file.people.map((p, i): Person => ({ id: ids[i]!, name: p.name, email: p.email, company: file.company, role: MEMBER_ROLE[p.role], ...(!known.has(ids[i]!) && { password: random(12) }) }));
  return { statements: (await Promise.all(people.map((p) => personSql(p, file.name)))).flat(), added: people.filter((p) => p.password !== undefined) };
}
