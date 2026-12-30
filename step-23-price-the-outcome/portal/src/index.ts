import { MOST_BYTES } from "../../shared/src/file-type.ts";
import { answerActions, caseOf, statesOf, suppliersOf, waitingActions } from "./actions.ts";
import { companyNames, namesOf, signIn, signOut, whoIs, type Who } from "./auth.ts";
import { budgetOf } from "./budget.ts";
import { companyOf, runMorningAsMe, runMorningAsWorker, type Company } from "./companies.ts";
import { MOST_ON_PAGE, SLO_SCHEDULE } from "./config.ts";
import { beginConnect, finishConnect, forgetConnect } from "./connect.ts";
import { disputesPage, reportPage } from "./billing-pages.ts";
import { dispute, disputesOf } from "./disputes.ts";
import { reportOf } from "./report.ts";
import { listDispatches } from "./dispatches.ts";
import { listDreams, openDream } from "./dreams.ts";
import { fileOf, listFiles, putAside } from "./files.ts";
import { holdOf, OnHold, pauseCompany, resumeCompany } from "./holds.ts";
import { HostError } from "./host.ts";
import { AS_ORIGINAL, HEADERS, STYLE } from "./html.ts";
import { onMessages } from "./inbox.ts";
import { answerFile, FileRefused, takeIn } from "./intake.ts";
import { originalOf } from "./storage.ts";
import { recoverNow, startPayment } from "./payment-run.ts";
import { pauseOf } from "./pauses.ts";
import { linesOf, listPayments, readPayment } from "./payments.ts";
import { answeredPage, approvalsPage, casePage, dreamPage, dreamsPage, filePage, filesPage, incidentPage, lessonPage, lessonsPage, messagesPage, noCompanyPage, paymentPage, problemPage, qualityPage, questionsPage, reviewPage, reviewsPage, runPage, runsPage, signInPage } from "./pages.ts";
import { answerLesson, listLessons, openLesson, textsOf } from "./promotions.ts";
import { answerQuestion, listQuestions } from "./questions.ts";
import { Finding } from "../../shared/src/review.ts";
import { onJudge } from "./judge.ts";
import { onRegression } from "./regression.ts";
import { newErrors, openOriginal, openReview, openReviews, qualityOf, reasonsOf, saveReview } from "./reviews.ts";
import { answerProposals, listCompanyRuns, listProposals, listRuns, openRun, startRun, vaultOf, type Decisions, type Started } from "./runs.ts";
import { monthEndOf, onClock } from "./schedule.ts";
import { openIncident as openServiceIncident, openService, overview, readIncident, statusOf, updateIncident } from "./service-desk.ts";
import { companyServicePage, serviceIncidentPage, servicePage, statusPage } from "./service-pages.ts";
import { measureAll } from "./slo.ts";
import { closeIncident, correct, listIncidents, openIncident, takeBack } from "./watch.ts";
import { onEmailWebhook, onInvoiceWebhook } from "./webhook.ts";

export { CaseLease } from "./case-lease.ts";
export { PaymentRun } from "./payment-run.ts";
export { ReviewSample } from "./review-sample.ts";

const go = (location: string, cookies: string[] = []) => {
  const headers = new Headers({ ...HEADERS, location });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 303, headers });
};
class BadRequest extends Error {}
const ACTION_ID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** The fields of a small form. A field that is not expected is refused, not ignored: nobody names a company or a vault. */
async function fieldsOf(request: Request, expected: (name: string) => boolean): Promise<Map<string, string>> {
  const body = new TextDecoder().decode(await request.arrayBuffer());
  if (body.length > 20_000) throw new BadRequest("This form is too long.");
  if (body && !request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")) throw new BadRequest("Send a form.");
  const fields = new Map<string, string>();
  for (const [name, value] of new URLSearchParams(body)) {
    if (!expected(name) || fields.has(name)) throw new BadRequest("This request has a field that is not allowed here.");
    fields.set(name, value);
  }
  return fields;
}

/** The one file of an upload form. */
async function uploadOf(request: Request): Promise<{ name: string; bytes: Uint8Array }> {
  const most = MOST_BYTES + 10_000;
  if (Number(request.headers.get("content-length") ?? 0) > most) throw new FileRefused(`This file is larger than ${MOST_BYTES / 1_000_000} MB.`);
  const type = request.headers.get("content-type") ?? "";
  if (!type.startsWith("multipart/form-data")) throw new BadRequest("Send a file.");
  const body = await request.arrayBuffer();
  if (body.byteLength > most) throw new FileRefused(`This file is larger than ${MOST_BYTES / 1_000_000} MB.`);
  const form = await new Response(body, { headers: { "content-type": type } }).formData().catch(() => undefined);
  const [[name, file] = [], ...more] = [...(form?.entries() ?? [])];
  if (more.length > 0 || name !== "file" || !(file instanceof File)) throw new BadRequest("Send one file, and nothing else.");
  if (file.size === 0) throw new FileRefused("Choose a file first.");
  return { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) };
}

/** The job that a manager may start now. The month comes from the company's own clock, never from the browser. */
const monthEndFor = (who: Who, company: Company | undefined) => (who.role === "manager" && company ? monthEndOf(new Date(), company.time_zone) : undefined);

function afterStart(started: Started): Response {
  if ("busy" in started) return problemPage(409, "You have another run open. Wait until it has ended, then start this one.");
  return go("run" in started ? `/runs/${started.run}` : "/connect");
}

/** Stockroom's owner answers for the shared layer, and sees nothing else: every other page is a company's work. */
const OWNER_PAGES = ["GET /lessons", "GET /lessons/:id", "POST /lessons/:id/answer", "POST /lessons/:id/take-back"];
/** Stockroom's reviewers see their queue and the cases in it. What they find reaches a memory only through the dream and the protocol. */
const REVIEWER_PAGES = ["GET /reviews", "GET /reviews/:id", "GET /reviews/:id/original", "POST /reviews/:id/finding"];
/** Stockroom's operators see how the service of each company is. No page of theirs shows a document of one. */
const OPERATOR_PAGES = ["GET /service", "GET /service/:id", "POST /service/:id/pause", "POST /service/:id/resume", "POST /service/:id/incident", "GET /service-incidents/:id", "POST /service-incidents/:id/update"];
/** One company's lessons, incidents and dreams are for its managers. */
const notForClerks = () => problemPage(403, "Only a manager sees this.");

/** The original file of a case. The type is what the first bytes said, and never what the sender said. */
const originalResponse = (file: { type: string; name: string }, bytes: Uint8Array) =>
  new Response(bytes, { headers: { ...AS_ORIGINAL, "content-type": file.type, "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(file.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}` } });

const NOT_OPEN = "This case does not wait for a review. Open the queue again.";
async function review(request: Request, env: Env, who: Who, at: string, id: string): Promise<Response> {
  if (at === "GET /reviews") {
    const [open, names] = await Promise.all([openReviews(who), companyNames(env)]);
    return reviewsPage(who, open, names);
  }
  if (!ACTION_ID.test(id)) return problemPage(404, NOT_OPEN);
  if (at === "GET /reviews/:id") {
    const [opened, names] = await Promise.all([openReview(who, id), companyNames(env)]);
    return opened ? reviewPage(who, opened, names.get(opened.item.org_id) ?? opened.item.org_id) : problemPage(404, NOT_OPEN);
  }
  if (at === "GET /reviews/:id/original") {
    const found = await openOriginal(who, id);
    const bytes = found && (await originalOf({ orgId: found.orgId, userId: who.userId }, found.file.sha256));
    return bytes ? originalResponse(found.file, bytes) : problemPage(404, "There is no such file.");
  }
  const fields = await fieldsOf(request, (name) => ["outcome", "error", "because", "clear"].includes(name) || name.startsWith("tick:"));
  const finding = Finding.safeParse({ outcome: fields.get("outcome"), error: fields.get("error") || null, because: fields.get("because") ?? "" });
  if (!finding.success) throw new BadRequest("Choose an outcome and give a reason. An error needs its type, and a correct invoice has none.");
  const clear = fields.get("clear");
  if (clear !== undefined && clear !== "yes" && clear !== "no") throw new BadRequest("Say whether the message is clear.");
  const corrects = [...fields.keys()].filter((name) => name.startsWith("tick:")).map((name) => name.slice("tick:".length));
  if (corrects.length > 20 || !corrects.every((one) => ACTION_ID.test(one))) throw new BadRequest("This form does not name actions of the page.");
  if (corrects.length > 0 && finding.data.outcome !== "wrong") throw new BadRequest('Only the outcome "wrong" takes an action back.');
  const saved = await saveReview(who, id, { ...finding.data, clear: clear === undefined ? null : clear === "yes", corrects });
  if (saved === "untouched") throw new BadRequest("This invoice is marked ready to pay. When that is wrong, tick the action that has to be taken back.");
  return saved === "saved" ? go("/reviews") : problemPage(409, NOT_OPEN);
}

/** What an operator writes. The company reads it, so it can't be empty. */
function wordsOf(fields: Map<string, string>, name: string, most: number): string {
  const words = (fields.get(name) ?? "").trim();
  if (!words || words.length > most) throw new BadRequest(`Write at least a word, and at most ${most} characters. The company reads it.`);
  return words;
}
async function service(request: Request, env: Env, who: Who, at: string, id: string): Promise<Response> {
  const none = () => problemPage(404, "There is no such company or incident.");
  const names = await companyNames(env);
  switch (at) {
    case "GET /service":
      return servicePage(who, await overview(who), names);
    case "GET /service/:id": {
      const opened = await openService(who, id);
      return opened ? companyServicePage(who, opened, names.get(opened.company.org_id) ?? opened.company.org_id, await namesOf(env, opened.company.org_id)) : none();
    }
    case "POST /service/:id/pause":
    case "POST /service/:id/resume": {
      const because = wordsOf(await fieldsOf(request, (name) => name === "because"), "because", 300);
      const done = await (at.endsWith("/pause") ? pauseCompany : resumeCompany)(who, id, because);
      return done ? go(`/service/${id}`) : problemPage(409, "Somebody was faster, or there is no such company. Open its page again.");
    }
    case "POST /service/:id/incident": {
      const fields = await fieldsOf(request, (name) => name === "severity" || name === "words");
      const severity = Number(fields.get("severity"));
      if (![1, 2, 3].includes(severity)) throw new BadRequest("Choose a severity.");
      const incident = await openServiceIncident(who, id, severity, wordsOf(fields, "words", 1000));
      return incident ? go(`/service-incidents/${incident}`) : none();
    }
    case "GET /service-incidents/:id": {
      const found = await readIncident(who, id);
      return found ? serviceIncidentPage(who, found, names.get(found.incident.org_id) ?? found.incident.org_id, await namesOf(env, found.incident.org_id)) : none();
    }
    default: {
      const fields = await fieldsOf(request, (name) => name === "words" || name === "say");
      const say = fields.get("say");
      if (say !== "update" && say !== "over") throw new BadRequest("Send an update, or close the incident with it.");
      return (await updateIncident(who, id, wordsOf(fields, "words", 1000), say === "over")) ? go(`/service-incidents/${id}`) : problemPage(409, "This incident is over, or there is none.");
    }
  }
}

async function signedIn(request: Request, env: Env, who: Who, at: string, id: string): Promise<Response> {
  if (who.role === "owner" && !OWNER_PAGES.includes(at)) return at === "GET /" || at === "GET /runs" ? go("/lessons") : problemPage(403, "This page belongs to a company. You answer for the lessons that every company reads.");
  if (who.role === "reviewer") return REVIEWER_PAGES.includes(at) ? review(request, env, who, at, id) : at === "GET /" || at === "GET /runs" ? go("/reviews") : problemPage(403, "This page belongs to a company. You review the cases in the queue.");
  if (who.role === "operator") return OPERATOR_PAGES.includes(at) ? service(request, env, who, at, id) : at === "GET /" || at === "GET /runs" ? go("/service") : problemPage(403, "This page belongs to a company. You see how the service is, and none of a company's work.");
  switch (at) {
    case "GET /":
      return go("/runs");
    case "GET /lessons": {
      if (who.role === "clerk") return notForClerks();
      return lessonsPage(who, await listLessons(who), who.role === "manager" ? await listIncidents(who) : []);
    }
    case "GET /lessons/:id": {
      if (who.role === "clerk") return notForClerks();
      const opened = ACTION_ID.test(id) ? await openLesson(who, id) : undefined;
      if (!opened) return problemPage(404, "There is no such lesson.");
      const [texts, names, incidents] = await Promise.all([textsOf(opened.lesson), namesOf(env, who.orgId), who.role === "manager" ? listIncidents(who) : []]);
      return lessonPage(who, opened, texts, names, incidents.filter((i) => i.lesson === id));
    }
    case "POST /lessons/:id/answer": {
      if (who.role === "clerk") return notForClerks();
      const fields = await fieldsOf(request, (name) => name === "shown" || name === "because" || name === "say");
      const say = fields.get("say");
      if (say !== "approve" && say !== "reject" && say !== "seen") throw new BadRequest("Answer approve or reject.");
      const kept = ACTION_ID.test(id) && (await answerLesson(who, id, fields.get("shown") ?? "", say, (fields.get("because") ?? "").trim().slice(0, 300)));
      return kept ? go(`/lessons/${id}`) : problemPage(409, "This lesson does not wait for your answer as you saw it. Open it again.");
    }
    case "POST /lessons/:id/take-back": {
      if (who.role === "clerk") return notForClerks();
      const because = ((await fieldsOf(request, (name) => name === "because")).get("because") ?? "").trim().slice(0, 300);
      if (!because) throw new BadRequest("Say what went wrong. The report after it needs a cause.");
      return ACTION_ID.test(id) && (await takeBack(who, id, because)) ? go(`/lessons/${id}`) : problemPage(409, "There is no such lesson of yours that is published now.");
    }
    case "GET /incidents/:id": {
      if (who.role !== "manager") return notForClerks();
      const found = ACTION_ID.test(id) ? await openIncident(who, id) : undefined;
      return found ? incidentPage(who, found, await namesOf(env, who.orgId)) : problemPage(404, "There is no such incident.");
    }
    case "POST /incidents/:id/correct": {
      if (who.role !== "manager") return notForClerks();
      const wrong = [...(await fieldsOf(request, (name) => name.startsWith("tick:"))).keys()].map((name) => name.slice("tick:".length));
      if (wrong.length === 0) throw new BadRequest("Tick at least one action first.");
      if (wrong.length > MOST_ON_PAGE || ![id, ...wrong].every((one) => ACTION_ID.test(one))) throw new BadRequest("This form does not name actions of the page.");
      const asked = await correct(who, id, wrong);
      if (!asked) return problemPage(409, "These actions can't be corrected from here any more. Open the incident again.");
      return asked.some((a) => a.status === "refused") ? answeredPage(who, asked) : go(`/incidents/${id}`);
    }
    case "POST /incidents/:id/close": {
      if (who.role !== "manager") return notForClerks();
      const corrected = ((await fieldsOf(request, (name) => name === "corrected")).get("corrected") ?? "").trim().slice(0, 1000);
      if (!corrected) throw new BadRequest("Say what was corrected, or that nothing had to be.");
      return ACTION_ID.test(id) && (await closeIncident(who, id, corrected)) ? go(`/incidents/${id}`) : problemPage(409, "There is no such open incident.");
    }
    case "GET /connect":
      return beginConnect(env, who);
    case "GET /connect/callback": {
      const problem = await finishConnect(env, request, who);
      if (!problem) return go("/runs", [forgetConnect(env)]);
      const response = problemPage(400, problem);
      response.headers.append("set-cookie", forgetConnect(env));
      return response;
    }
    case "GET /runs": {
      const [runs, companyRuns, vault, company, payments, budget, pause, hold, errors] = await Promise.all([listRuns(who), listCompanyRuns(who), vaultOf(who), companyOf(who), listPayments(who), budgetOf(who), pauseOf(who), holdOf(who), newErrors(who)]);
      return runsPage(who, { runs, companyRuns, payments, storedUntil: vault?.ends_at, company, monthEnd: monthEndFor(who, company), budget, pause, hold, errors });
    }
    case "POST /runs": {
      await fieldsOf(request, () => false);
      return afterStart(await startRun(who));
    }
    case "POST /payment-runs": {
      await fieldsOf(request, () => false);
      const started = await startPayment(who);
      return go("payment" in started ? `/payment-runs/${started.payment}` : "/connect");
    }
    case "POST /pause/try-again": {
      if (who.role !== "manager") return problemPage(403, "Only a manager decides this.");
      await fieldsOf(request, () => false);
      const run = await recoverNow(who);
      return run ? go(`/payment-runs/${run.id}`) : problemPage(409, "The worker does not wait for this decision any more.");
    }
    case "GET /payment-runs/:id": {
      const run = await readPayment(who, id);
      if (!run) return problemPage(404, "There is no such payment run.");
      const lines = await linesOf(who, id);
      const states = await statesOf(who.orgId, lines.map((l) => l.document)).catch((error: unknown) => {
        if (!(error instanceof HostError)) throw error;
        return undefined;
      });
      return paymentPage(who, run, lines, states);
    }
    case "POST /month-end": {
      if (who.role !== "manager") return problemPage(403, "Only a manager starts the month-end job.");
      await fieldsOf(request, () => false);
      const job = monthEndFor(who, await companyOf(who));
      return job ? afterStart(await startRun(who, job)) : problemPage(409, "Stockroom has not set up your company's clock yet, so the month is not known. Ask Stockroom to do it.");
    }
    case "POST /morning/me":
    case "POST /morning/worker": {
      await fieldsOf(request, () => false);
      const changed = await (at.endsWith("/me") ? runMorningAsMe(who) : runMorningAsWorker(who));
      return changed ? go("/runs") : problemPage(409, "Somebody else's sign-in is used for the morning triage. A manager can change that.");
    }
    case "GET /runs/:id": {
      const opened = await openRun(who, id);
      return opened ? runPage(who, opened) : problemPage(404, "There is no such run.");
    }
    case "GET /status":
      return statusPage(who, await statusOf(who));
    case "GET /messages":
      return messagesPage(who, await listDispatches(who));
    case "GET /questions": {
      const [questions, names] = await Promise.all([listQuestions(who), namesOf(env, who.orgId)]);
      return questionsPage(who, questions, names);
    }
    case "POST /questions/:id/answer": {
      const text = ((await fieldsOf(request, (name) => name === "answer")).get("answer") ?? "").trim();
      if (!text || text.length > 500) throw new BadRequest("Write an answer of at most 500 characters.");
      return ACTION_ID.test(id) && (await answerQuestion(who, id, text)) ? go("/questions") : problemPage(409, "This question does not wait for an answer any more. Open the questions again.");
    }
    case "GET /approvals": {
      if (who.role !== "manager") return problemPage(403, "Only a manager approves.");
      const [waiting, questions, names, budget] = await Promise.all([waitingActions(who), listProposals(who), namesOf(env, who.orgId), budgetOf(who)]);
      return approvalsPage(who, waiting, questions, names, MOST_ON_PAGE, budget, await reasonsOf(who, waiting.map((a) => a.run)));
    }
    case "POST /approvals": {
      if (who.role !== "manager") return problemPage(403, "Only a manager approves.");
      const fields = await fieldsOf(request, (name) => name === "because" || name === "say" || name === "shown" || name.startsWith("tick:"));
      const say = fields.get("say");
      if (say !== "approve" && say !== "reject" && say !== "approve-all") throw new BadRequest("Answer approve or reject.");
      const ticked = [...fields.keys()].filter((name) => name.startsWith("tick:")).map((name) => name.slice("tick:".length));
      const ids = say === "approve-all" ? (fields.get("shown") ?? "").split(" ").filter(Boolean) : ticked;
      if (ids.length === 0) throw new BadRequest("Tick at least one action first.");
      if (ids.length > MOST_ON_PAGE || !ids.every((one) => ACTION_ID.test(one))) throw new BadRequest("This form does not name actions of the page.");
      const said = await answerActions(who, ids, say === "reject" ? "reject" : "approve", (fields.get("because") ?? "").trim().slice(0, 300));
      if (said.every((a) => a.status === "gone")) return problemPage(404, "Nothing waits for an answer there.");
      return said.some((a) => a.status === "gone" || a.status === "refused" || (a.status === "rejected") !== (say === "reject")) ? answeredPage(who, said) : go("/approvals");
    }
    case "GET /quality": {
      if (who.role !== "manager") return notForClerks();
      const [quality, names] = await Promise.all([qualityOf(who), namesOf(env, who.orgId)]);
      return qualityPage(who, quality, names);
    }
    case "GET /disputes":
      return who.role === "manager" ? disputesPage(who, await disputesOf(who)) : notForClerks();
    case "POST /disputes": {
      if (who.role !== "manager") return notForClerks();
      const fields = await fieldsOf(request, (name) => name === "invoice" || name === "because");
      const [invoice, because] = ["invoice", "because"].map((name) => (fields.get(name) ?? "").trim()) as [string, string];
      if (!invoice || invoice.length > 40 || !because || because.length > 300) throw new BadRequest("Name one invoice, and say in at most 300 characters what was wrong.");
      return (await dispute(who, invoice, because)) ? go("/disputes") : problemPage(409, "This invoice can't be disputed. It is not closed, it was closed too long ago, or it was disputed before.");
    }
    case "GET /report":
    case "GET /report/last-week": {
      if (who.role !== "manager") return notForClerks();
      const company = await companyOf(who);
      return company ? reportPage(who, await reportOf(who, company.time_zone, at === "GET /report" ? 0 : 1)) : problemPage(409, "Stockroom has not set up your company's clock yet, so the week is not known. Ask Stockroom to do it.");
    }
    case "GET /dreams":
      return who.role === "manager" ? dreamsPage(who, await listDreams(who)) : problemPage(403, "Only a manager sees this.");
    case "GET /dreams/:id": {
      if (who.role !== "manager") return problemPage(403, "Only a manager sees this.");
      const opened = await openDream(who, id);
      return opened ? dreamPage(who, opened) : problemPage(404, "There is no such page.");
    }
    case "GET /upload":
      return filesPage(who, await listFiles(who));
    case "POST /upload": {
      const ready = (await companyOf(who))?.service_vault;
      if (!ready) return problemPage(409, "Stockroom has not set up the worker for your company yet, so nobody would read the file. Ask Stockroom to do it.");
      const { file } = await takeIn(who, { ...(await uploadOf(request)), source: "upload", sentBy: who.userId });
      return go(`/files/${file.id}`);
    }
    case "GET /files/:id": {
      const file = await fileOf(who, id);
      if (!file) return problemPage(404, "There is no such file.");
      const asksSupplier = file.status === "unsure" && file.open.some((o) => o.name === "supplier");
      return filePage(who, file, await namesOf(env, who.orgId), asksSupplier ? await suppliersOf(who) : []);
    }
    case "GET /files/:id/original": {
      const file = await fileOf(who, id);
      const bytes = file && (await originalOf(who, file.sha256));
      if (!bytes) return problemPage(404, "There is no such file.");
      return originalResponse(file, bytes);
    }
    case "POST /files/:id/answers": {
      const fields = await fieldsOf(request, (name) => name.startsWith("field:"));
      const result = await answerFile(who, id, new Map([...fields].map(([name, value]) => [name.slice("field:".length), value])));
      if (result === "answered") return go(`/files/${id}`);
      return result === "gone" ? problemPage(404, "There is no such file.") : problemPage(409, "The open fields have changed. Open the file again, and answer every one.");
    }
    case "POST /files/:id/aside": {
      await fieldsOf(request, () => false);
      return (await putAside(who, id)) ? go("/upload") : problemPage(404, "No such file waits for a person.");
    }
    case "GET /cases/:id": {
      let document: string;
      try {
        document = decodeURIComponent(id);
      } catch {
        throw new BadRequest("This is not a document number.");
      }
      const events = document.length <= 40 ? await caseOf(who, document) : [];
      return events.length > 0 ? casePage(who, document, events, await namesOf(env, who.orgId)) : problemPage(404, "There is no such case.");
    }
    case "POST /runs/:id/answers": {
      if (who.role !== "manager") return problemPage(403, "Only a manager answers questions.");
      const fields = await fieldsOf(request, (name) => name === "because" || name.startsWith("answer:"));
      const because = (fields.get("because") ?? "").trim().slice(0, 300);
      fields.delete("because");
      const decisions: Decisions = new Map();
      for (const [name, said] of fields) {
        if (said !== "approve" && said !== "reject") throw new BadRequest("Answer approve or reject.");
        decisions.set(name.slice("answer:".length), said);
      }
      const result = await answerProposals(who, id, decisions, because);
      if (result === "answered") return go("/approvals");
      return result === "gone" ? problemPage(404, "Nothing waits for an answer there.") : problemPage(409, "The questions have changed. Open them again, and answer every one.");
    }
    default:
      return problemPage(404, "There is no such page.");
  }
}

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/style.css") return new Response(STYLE, { headers: { ...HEADERS, "content-type": "text/css" } });
  if (request.method !== "GET" && request.method !== "POST") return problemPage(405, "This page can't be used that way.");
  // Not from a browser: this caller proves itself with a signature.
  if (request.method === "POST" && url.pathname === "/webhooks/invoice" && !url.search) return onInvoiceWebhook(env, request);
  if (request.method === "POST" && url.pathname === "/webhooks/email" && !url.search) return onEmailWebhook(env, request);
  if (url.pathname.startsWith("/regression/") && !url.search) return onRegression(request, url.pathname);
  if (url.pathname.startsWith("/judge/") && !url.search) return onJudge(request, url.pathname);
  // Another site's form can carry a person's cookie, but not our Origin.
  if (request.method === "POST" && request.headers.get("origin") !== env.PORTAL_URL) return problemPage(403, "This form was not sent from the portal.");
  const parts = url.pathname.split("/").slice(1);
  const id = ["runs", "payment-runs", "cases", "files", "dreams", "lessons", "incidents", "questions", "reviews", "service", "service-incidents"].includes(parts[0]!) ? (parts[1] ?? "") : "";
  const at = `${request.method} /${id ? [parts[0], ":id", ...parts.slice(2)].join("/") : parts.join("/")}`;
  if (url.search && at !== "GET /connect/callback") throw new BadRequest("This address takes no parameters.");

  if (at === "POST /sign-in") {
    const fields = await fieldsOf(request, (name) => name === "email" || name === "password");
    const answer = await signIn(env, request, fields.get("email") ?? "", fields.get("password") ?? "");
    if (answer.ok) return go("/runs", answer.headers.getSetCookie());
    return answer.status === 429 ? signInPage("Too many tries. Wait a little.", 429) : signInPage("The email or the password is wrong.", 401);
  }
  if (at === "POST /sign-out") return go("/sign-in", (await signOut(env, request)).headers.getSetCookie());
  if (at === "GET /sign-in") return signInPage();

  const found = await whoIs(env, request);
  if (!found.signedIn) return go("/sign-in");
  return found.who ? signedIn(request, env, found.who, at, id) : noCompanyPage();
}

export default {
  async fetch(request, env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (error) {
      if (error instanceof BadRequest || error instanceof FileRefused) return problemPage(400, error.message);
      if (error instanceof OnHold) return problemPage(409, error.message);
      // The log gets the kind of error and a number to find it by. Messages can hold a person's data.
      const reference = crypto.randomUUID();
      console.error(JSON.stringify({ reference, error: error instanceof Error ? error.name : "unknown", ...(error instanceof HostError && { status: error.status }) }));
      return problemPage(error instanceof HostError ? 502 : 500, `Something went wrong on our side. Try again. Reference: ${reference}`);
    }
  },
  scheduled: (controller) => (controller.cron === SLO_SCHEDULE ? measureAll : onClock)(new Date(controller.scheduledTime)),
  queue: (batch, env) => onMessages(batch, env),
} satisfies ExportedHandler<Env>;
