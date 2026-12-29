// Faults on purpose, for the drill. A part asks a small server on this computer (actions/scripts/faults.ts) whether it must fail now.
// Production can't turn this on: its configuration refuses the setting (settingFor in faults-setting.ts), and the code asks no address but localhost,
// where a deployed Worker finds nobody.

export const FAULTS = ["api_overload", "rate_limited", "db_slow", "connector_timeout", "step_crash", "dispatcher_crash"] as const;
export type Fault = (typeof FAULTS)[number];

/** True when this fault must happen now, at this company. `at` names the place, such as a step of the Workflow. */
export type Strike = (fault: Fault, orgId: string, at: string) => Promise<boolean>;

const LOCAL = /^http:\/\/localhost:\d{2,5}$/;
/** Is a drill on? Then the long waits of on-fault.ts are short. Any other address than one on this computer means no. */
export const inDrill = (setting: string | undefined): boolean => LOCAL.test(setting ?? "");

/** After a faults server was not there, it is not asked again for this long. */
export const SILENT_SECONDS = 10;
/** Until when each address is left alone. */
const silentUntil = new Map<string, number>();

/**
 * Without a drill nothing is ever asked. A faults server that is not there means no fault. Between two drills it is gone while
 * the parts still run, and a Worker on Windows needs 2 seconds to find that out. Asked in every transaction, that held the
 * database so long that the cost report after a drill failed.
 */
export function strikesOf(setting: string | undefined): Strike {
  if (!inDrill(setting)) return async () => false;
  return async (fault, orgId, at) => {
    if (Date.now() < (silentUntil.get(setting!) ?? 0)) return false;
    const response = await fetch(`${setting}/strike`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fault, org_id: orgId, at }) }).catch(() => undefined);
    if (!response) silentUntil.set(setting!, Date.now() + SILENT_SECONDS * 1000);
    if (!response?.ok) return false;
    return ((await response.json().catch(() => undefined)) as { strike?: unknown } | undefined)?.strike === true;
  };
}
/** What a part throws when it "dies". Nothing in the code may catch it as an ordinary error of a service. */
export class PurposelyDead extends Error {}
export const wait = (seconds: number) => new Promise<void>((done) => setTimeout(done, seconds * 1000));
