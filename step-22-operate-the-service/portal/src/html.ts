/** HTML that this file made. Everything else that goes into a page is text, and is escaped. */
export class Html {
  readonly text: string;
  constructor(text: string) {
    this.text = text;
  }
}
type Part = Html | string | number | Part[] | undefined | false;
const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const show = (part: Part): string =>
  part === undefined || part === false ? "" : part instanceof Html ? part.text : Array.isArray(part) ? part.map(show).join("") : String(part).replace(/[&<>"']/g, (c) => ESCAPES[c]!);
export const html = (strings: TemplateStringsArray, ...parts: Part[]) => new Html(strings.reduce((all, text, i) => all + show(parts[i - 1]) + text));

export const STYLE = `body{font:16px/1.5 system-ui,sans-serif;max-width:52rem;margin:2rem auto;padding:0 1rem;color:#1f2328}
header{display:flex;gap:1rem;align-items:center;border-bottom:1px solid #d0d7de;margin-bottom:1.5rem;padding-bottom:.75rem}
header span{flex:1}label{display:block;margin:.6rem 0}input:not([type=radio],[type=checkbox]){display:block;width:100%;max-width:22rem;padding:.45rem;font:inherit}
fieldset label{display:inline-block;margin:0 1rem 0 0}button{padding:.45rem .9rem;font:inherit;cursor:pointer}
table{width:100%;border-collapse:collapse}th,td{text-align:left;padding:.4rem .6rem;border-bottom:1px solid #d0d7de;vertical-align:top}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f6f8fa;padding:1rem}td{overflow-wrap:anywhere}
fieldset{border:1px solid #d0d7de;margin:1rem 0}.note{background:#fff8c5;padding:.6rem 1rem}.muted{color:#59636e}td p{margin:0 0 .4rem}
textarea{display:block;width:100%;font:inherit}iframe,img{width:100%;border:1px solid #d0d7de}iframe{height:40rem}.sides{display:grid;grid-template-columns:1fr 1fr;gap:1.5rem}body:has(.sides){max-width:90rem}select{display:block;padding:.45rem;font:inherit}`;

export const HEADERS = {
  // No script runs on any page, ours or anybody's.
  "content-security-policy": "default-src 'none'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  // "no-referrer" would make browsers send "Origin: null" with our own forms.
  "referrer-policy": "same-origin",
  "cache-control": "no-store",
};

/** For the one page that shows an original beside its fields, and for the original inside it. Every other page shows no picture and no frame. */
export const WITH_ORIGINAL = { "content-security-policy": `${HEADERS["content-security-policy"]}; img-src 'self'; frame-src 'self'` };
export const AS_ORIGINAL = { ...HEADERS, "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'", "x-frame-options": "SAMEORIGIN" };

export function page(title: string, body: Html, { status = 200, headers = {} }: { status?: number; headers?: Record<string, string> } = {}): Response {
  const whole = html`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} · Stockroom</title><link rel="stylesheet" href="/style.css"></head><body>${body}</body></html>`;
  return new Response(whole.text, { status, headers: { ...HEADERS, "content-type": "text/html; charset=utf-8", ...headers } });
}
