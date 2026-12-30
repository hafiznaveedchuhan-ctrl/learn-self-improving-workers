// For the command line only. The host knows no list of companies: a session's vault names its own.
export const COMPANIES = { "karachi-foods": "Karachi Foods", "lahore-traders": "Lahore Traders" } as const;
export type Company = keyof typeof COMPANIES;

export function parseCompany(value: string | undefined): Company {
  if (value !== undefined && Object.hasOwn(COMPANIES, value)) return value as Company;
  throw new Error(`Name one company: --company ${Object.keys(COMPANIES).join(" or --company ")}`);
}
export const orgIdOf = (company: Company) => "org_" + company.replaceAll("-", "_");

/** The worker's own sign-in for one company, as a vault on the host. The other company's is never touched. */
export function workerVault(env: Record<string, string | undefined>, company: Company) {
  const prefix = `AP_WORKER_${company.replaceAll("-", "_").toUpperCase()}`;
  const need = (name: string) => {
    const value = env[name];
    if (!value) throw new Error(`${name} is missing. Start the connector with "npm run dev:local" in connector/, or run "npm run provision" there.`);
    return value;
  };
  return {
    org_id: orgIdOf(company),
    owner: "service",
    credential: { type: "client_credentials", client_id: need(`${prefix}_ID`), client_secret: need(`${prefix}_SECRET`) },
    ends_at: new Date(Date.now() + 86_400_000).toISOString(),
  };
}
