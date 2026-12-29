// The faults server of a drill, on this computer only. The parts ask it before each fault point whether they must fail now
// (shared/src/faults.ts), when they were started with FAULTS=http://localhost:8793. fault-drill.ts runs it by itself.
//   npm run faults -- step_crash karachi-foods 3     the next 3 times, at this company. To see one fault by hand
import { createServer, type Server } from "node:http";
import { FAULTS, type Fault } from "../../shared/src/faults.ts";

export const FAULTS_PORT = 8793;
export interface Plan {
  fault: Fault;
  orgId: string;
  /** How often it strikes. After that everything works again. */
  times: number;
}
export interface FaultsServer {
  /** Undefined ends the fault. Both start the count again. */
  set(plan: Plan | undefined): void;
  /** How often the fault struck since the last set, by place. */
  struck(): { total: number; at: Record<string, number> };
  /** The companies that have asked since the last set. A part that was started without FAULTS never asks. */
  asked(): Set<string>;
  close(): Promise<void>;
}

export async function startFaults(port = FAULTS_PORT): Promise<FaultsServer> {
  let plan: Plan | undefined;
  let at: Record<string, number> = {};
  let asked = new Set<string>();
  const total = () => Object.values(at).reduce((sum, n) => sum + n, 0);
  const server: Server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const answer = (status: number, value: object) => response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (request.method !== "POST" || request.url !== "/strike") return answer(404, { error: "Ask POST /strike." });
    let question: { fault?: unknown; org_id?: unknown; at?: unknown };
    try {
      question = JSON.parse(body);
    } catch {
      return answer(400, { error: "Not JSON." });
    }
    asked.add(String(question.org_id));
    const strike = plan !== undefined && question.fault === plan.fault && question.org_id === plan.orgId && total() < plan.times;
    if (strike) at[String(question.at)] = (at[String(question.at)] ?? 0) + 1;
    answer(200, { strike });
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(port, "localhost", done);
  });
  return {
    set(next) {
      [plan, at, asked] = [next, {}, new Set()];
    },
    struck: () => ({ total: total(), at: { ...at } }),
    asked: () => new Set(asked),
    close: () =>
      new Promise((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}

if (import.meta.main) {
  const [fault, company = "", times = "1"] = process.argv.slice(2);
  if (!FAULTS.some((f) => f === fault) || !/^[a-z]+(-[a-z]+)*$/.test(company) || !/^\d{1,6}$/.test(times)) throw new Error(`Give a fault, a company and how often, such as: step_crash karachi-foods 3. The faults are ${FAULTS.join(", ")}.`);
  const server = await startFaults();
  server.set({ fault: fault as Fault, orgId: "org_" + company.replaceAll("-", "_"), times: Number(times) });
  console.log(`${fault} strikes the next ${times} times at ${company}. Ctrl+C ends it.`);
  let last = 0;
  setInterval(() => {
    const { total, at } = server.struck();
    if (total !== last) console.log(`Struck ${total} times: ${JSON.stringify(at)}`);
    last = total;
  }, 1000);
}
