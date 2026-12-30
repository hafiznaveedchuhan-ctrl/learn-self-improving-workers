export const COMPANIES = ["karachi-foods", "lahore-traders"] as const;
export type Company = (typeof COMPANIES)[number];
/** The company's id in both databases: D1 (sign-in) and Postgres (records). */
/** Stockroom itself, the owner of the shared layer of the memory. It is no tenant: it has no records, and no token leads to it. */
export const STOCKROOM = "stockroom";
export const orgIdOf = (company: Company) => "org_" + company.replaceAll("-", "_");
