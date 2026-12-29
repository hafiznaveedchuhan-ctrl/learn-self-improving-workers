import type { Actor } from "./types.ts";

/** Asked again right before each write: may this actor act for this company now, or answer as its manager? The answer comes from the member table, never from the caller. */
export async function mayAct(db: D1Database, { orgId, userId }: Actor, role: "member" | "manager"): Promise<boolean> {
  if (userId === "service") {
    if (role === "manager") return false; // The worker never approves.
    return (await db.prepare("SELECT 1 AS ok FROM service_identity i JOIN tenant t ON t.organizationId=i.organizationId WHERE i.organizationId=? AND i.disabled=0 LIMIT 1").bind(orgId).first()) !== null;
  }
  const manager = role === "manager" ? " AND m.role IN ('admin','owner')" : "";
  return (await db.prepare(`SELECT 1 AS ok FROM member m JOIN tenant t ON t.organizationId=m.organizationId WHERE m.organizationId=? AND m.userId=?${manager} LIMIT 1`).bind(orgId, userId).first()) !== null;
}
