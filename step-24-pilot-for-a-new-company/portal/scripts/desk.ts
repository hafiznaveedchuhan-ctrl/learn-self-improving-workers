// What a reviewer of Stockroom does at the review desk, as code: review-weeks.ts and pilot.ts share it.
import { PORTAL } from "./local.ts";

export interface Finding {
  outcome: "correct" | "wrong";
  error?: string;
  because: string;
}
/** The reviewer opens every queued case and says what `look` found about its document. Answers with what was said. */
export async function reviewAll(cookie: string, look: (document: string) => Finding): Promise<{ document: string; finding: Finding }[]> {
  const page = async (path: string) => {
    const response = await fetch(`${PORTAL}${path}`, { headers: { cookie } });
    if (!response.ok) throw new Error(`${path} answered HTTP ${response.status}.`);
    return response.text();
  };
  const said = [];
  for (const [, id, document] of (await page("/reviews")).matchAll(/href="\/reviews\/([0-9a-f-]+)">([^<]+)</g)) {
    const text = await page(`/reviews/${id}`);
    const finding = look(document!);
    const wrong = finding.outcome === "wrong";
    const tick = /name="(tick:[0-9a-f-]+)"[^>]*> mark ready to pay/.exec(text)?.[1];
    if (wrong && !tick) throw new Error(`${document}: there is nothing to take back on its page.`);
    const form = new URLSearchParams({ outcome: finding.outcome, error: finding.error ?? "", because: finding.because, ...(text.includes('name="clear"') && { clear: "yes" }), ...(wrong && { [tick!]: "on" }) });
    const response = await fetch(`${PORTAL}/reviews/${id}/finding`, { method: "POST", redirect: "manual", headers: { cookie, origin: PORTAL }, body: form });
    if (response.status !== 303) throw new Error(`${document}: the finding got HTTP ${response.status}.`);
    said.push({ document: document!, finding });
  }
  return said;
}
