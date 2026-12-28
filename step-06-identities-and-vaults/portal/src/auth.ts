import { betterAuth } from "better-auth";
import { organization } from "better-auth/plugins";
import { PORTAL_SESSION_HOURS } from "./config.ts";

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

export interface Who {
  userId: string;
  name: string;
  orgId: string;
  company: string;
  role: "clerk" | "manager";
}
export type Found = { signedIn: false } | { signedIn: true; who?: Who };

/** The only place a request gets its person and company from. The member row is read again on every request. */
export async function whoIs(env: Env, request: Request): Promise<Found> {
  const session = await getAuth(env).api.getSession({ headers: request.headers });
  if (!session) return { signedIn: false };
  const { results } = await env.AUTH_DB.prepare(
    "SELECT m.organizationId, m.role, o.name FROM member m JOIN organization o ON o.id=m.organizationId JOIN tenant t ON t.organizationId=o.id WHERE m.userId=? LIMIT 2",
  )
    .bind(session.user.id)
    .all<{ organizationId: string; role: string; name: string }>();
  const [member, second] = results;
  // Somebody with two companies would have to name one in a request, so the portal does not serve them yet.
  if (!member || second) return { signedIn: true };
  const role = member.role === "admin" || member.role === "owner" ? "manager" : member.role === "member" ? "clerk" : undefined;
  if (!role) return { signedIn: true };
  return { signedIn: true, who: { userId: session.user.id, name: session.user.name, orgId: member.organizationId, company: member.name, role } };
}
