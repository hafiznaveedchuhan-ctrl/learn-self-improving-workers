export const COMPANIES = ["karachi-foods", "lahore-traders"] as const;
export type Company = (typeof COMPANIES)[number];
/** The company's id in both databases: D1 (sign-in) and Postgres (records). */
export const orgIdOf = (company: Company) => "org_" + company.replaceAll("-", "_");
