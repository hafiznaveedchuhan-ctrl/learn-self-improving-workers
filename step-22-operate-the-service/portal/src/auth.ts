import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import { PORTAL_SESSION_HOURS } from "./config.ts";
import { SHARED } from "../../shared/src/memory.ts";
import { SERVICE, type Actor } from "./db.ts";

const BASE_PATH = "/api/auth";
const build = (env: Env) =>
  betterAuth({
    database: env.AUTH_DB,
    secret: env.BETTER_AUTH_SECRET,
    baseURL: env.PORTAL_URL,
    basePath: BASE_PATH,
    trustedOrigins: [env.PORTAL_URL],
    // People are made by an operator (npm run provision in connector/), never by a form.
    emailAndPassword: { enabled: true, disableSignUp: true },
    session: { expiresIn: PORTAL_SESSION_HOURS * 3600, disableSessionRefresh: true },
    advanced: {
      // On localhost every port shares one set of cookies, and the connector has its own.
      cookiePrefix: "portal",
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },
    rateLimit: { enabled: true, storage: "database" },
    plugins: [organization({ creatorRole: "admin", allowUserToCreateOrganization: false })],
  });

let auth: ReturnType<typeof build> | undefined;
function getAuth(env: Env) {
  if (!(env.BETTER_AUTH_SECRET?.length >= 32)) throw new Error("BETTER_AUTH_SECRET is missing or too short.");
  return (auth ??= build(env));
}

/** Better Auth's own API is not open to the internet. The portal calls these two paths, with its rate limits on. */
function call(env: Env, request: Request, path: "/sign-in/email" | "/sign-out", body: object): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json", origin: env.PORTAL_URL });
  for (const name of ["cookie", "cf-connecting-ip", "user-agent"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  return getAuth(env).handler(new Request(env.PORTAL_URL + BASE_PATH + path, { method: "POST", headers, body: JSON.stringify(body) }));
}
export const signIn = (env: Env, request: Request, email: string, password: string) => call(env, request, "/sign-in/email", { email, password });
export const signOut = (env: Env, request: Request) => call(env, request, "/sign-out", {});

/** Asked again before every piece of work with nobody there: may this actor still act for this company, or answer as its manager? Gives the company's name. */
export async function mayAct(env: Env, { orgId, userId }: Actor, role: "member" | "manager" = "member"): Promise<string | undefined> {
  const [from, value] = userId === SERVICE ? ["service_identity i ON i.organizationId=o.id AND i.disabled=0 AND ?='service'", SERVICE] : [`member i ON i.organizationId=o.id AND i.userId=?${role === "manager" ? " AND i.role IN ('admin','owner')" : ""}`, userId];
  const row = await env.AUTH_DB.prepare(`SELECT o.name FROM organization o JOIN tenant t ON t.organizationId=o.id JOIN ${from} WHERE o.id=? LIMIT 1`)
    .bind(value, orgId)
    .first<{ name: string }>();
  return row?.name;
}

/** The names of a company's people, for its own pages, and of Stockroom's reviewers and operators. Somebody who has left is not in it. */
export async function namesOf(env: Env, orgId: string): Promise<Map<string, string>> {
  const { results } = await env.AUTH_DB.prepare("SELECT u.id,u.name||CASE WHEN m.organizationId=?1 THEN '' ELSE ', Stockroom' END AS name FROM member m JOIN user u ON u.id=m.userId WHERE m.organizationId=?1 OR (m.organizationId=?2 AND m.role IN ('reviewer','operator'))").bind(orgId, SHARED).all<{ id: string; name: string }>();
  return new Map(results.map((r) => [r.id, r.name]));
}

/** The names of all companies, for Stockroom's own pages. */
export async function companyNames(env: Env): Promise<Map<string, string>> {
  const { results } = await env.AUTH_DB.prepare("SELECT o.id,o.name FROM organization o JOIN tenant t ON t.organizationId=o.id").all<{ id: string; name: string }>();
  return new Map(results.map((r) => [r.id, r.name]));
}

export interface Who {
  userId: string;
  name: string;
  orgId: string;
  company: string;
  /**
   * The owner is Stockroom's own person, who answers for the shared layer of the memory and sees no company's work.
   * A reviewer is Stockroom's too, and sees one queued case at a time.
   * An operator is Stockroom's too, and sees how the service is, but nothing of a company's work.
   */
  role: "clerk" | "manager" | "owner" | "reviewer" | "operator";
}
export type Found = { signedIn: false } | { signedIn: true; who?: Who };

/** The only place a request gets its person and company from. The member row is read again on every request. */
export async function whoIs(env: Env, request: Request): Promise<Found> {
  const session = await getAuth(env).api.getSession({ headers: request.headers });
  if (!session) return { signedIn: false };
  const { results } = await env.AUTH_DB.prepare(
    "SELECT m.organizationId, m.role, o.name FROM member m JOIN organization o ON o.id=m.organizationId LEFT JOIN tenant t ON t.organizationId=o.id WHERE m.userId=? AND (t.organizationId IS NOT NULL OR o.id=?) LIMIT 2",
  )
    // Stockroom itself is no tenant: it has no records, and the connector gives its people nothing.
    .bind(session.user.id, SHARED)
    .all<{ organizationId: string; role: string; name: string }>();
  const [member, second] = results;
  // Somebody with two companies would have to name one in a request, so the portal does not serve them yet.
  if (!member || second) return { signedIn: true };
  const above = member.role === "admin" || member.role === "owner";
  const role = member.organizationId === SHARED ? (above ? "owner" : member.role === "reviewer" || member.role === "operator" ? member.role : undefined) : above ? "manager" : member.role === "member" ? "clerk" : undefined;
  if (!role) return { signedIn: true };
  return { signedIn: true, who: { userId: session.user.id, name: session.user.name, orgId: member.organizationId, company: member.name, role } };
}
