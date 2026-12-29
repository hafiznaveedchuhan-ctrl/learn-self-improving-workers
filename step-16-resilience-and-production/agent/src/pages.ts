import { extractImages, extractText, getDocumentProxy, inspectPages } from "unpdf";
import { MOST_BYTES, typeOf } from "../../shared/src/file-type.ts";

// Opens an invoice file for the reader: the text of each page, or its picture when the page is a scan.
// What it can't open for certain goes to a person. It never gives a half of a document.

export const MOST_PAGES = 10;
/** The model reads this many pictures in one request (console.groq.com/docs/vision, checked on 2026-12-29). */
export const MOST_PICTURES = 3;
/** A page of A4 at 300 dots for each inch has 8.7 million. More would not fit in a Worker's memory once it is unpacked. */
const MOST_PIXELS = 9_000_000;
/** All pictures of one request. The service takes 20 MB, and base64 adds a third. */
const MOST_PICTURE_BYTES = 14_000_000;

export interface Page {
  number: number;
  /** The page's own text, or a picture of it. Never both: the text under a scan is another program's guess. */
  text?: string;
  picture?: { type: "image/png" | "image/jpeg"; bytes: Uint8Array };
}
export type Opened = { pages: Page[] } | { refused: string };

/** Fewer letters than this is a stamp or a page number, not a page of text. */
const LEAST_TEXT = 20;

export async function openFile(bytes: Uint8Array): Promise<Opened> {
  const type = typeOf(bytes);
  if (!type) return { refused: "It is no PDF, PNG or JPEG file." };
  if (bytes.length > MOST_BYTES) return { refused: `It is larger than ${MOST_BYTES / 1_000_000} MB.` };
  if (type !== "application/pdf") return { pages: [{ number: 1, picture: { type, bytes } }] };
  try {
    return await openPdf(bytes);
  } catch (error) {
    // The library's own words can hold parts of the file, so only the kind of error goes on.
    return { refused: error instanceof Error && error.name === "PasswordException" ? "It has a password." : "This PDF can't be opened." };
  }
}

async function openPdf(bytes: Uint8Array): Promise<Opened> {
  // The library takes the bytes over, so it gets a copy. 0: no warnings about fonts, which only a drawing would need.
  const pdf = await getDocumentProxy(bytes.slice(), { maxImageSize: MOST_PIXELS, verbosity: 0 });
  try {
    if (pdf.numPages > MOST_PAGES) return { refused: `It has ${pdf.numPages} pages, and the reader takes ${MOST_PAGES}.` };
    const [{ pages: looks }, { text }] = [await inspectPages(pdf), await extractText(pdf)];
    const pages: Page[] = [];
    let [pictures, size] = [0, 0];
    for (const [i, look] of looks.entries()) {
      const number = i + 1;
      // The library leaves out a picture that is too large, so such a page looks empty. An invoice with a page missing is no invoice.
      if (look.textLength === 0 && look.imageCount === 0) return { refused: `Page ${number} is empty, or its picture is too large to open.` };
      const covered = look.imageCoverage > 0.5;
      if (!covered && look.invisibleTextLength > 0) return { refused: `Page ${number} holds text that nobody can see.` };
      if (!covered && (look.textLength >= LEAST_TEXT || look.imageCount === 0)) {
        pages.push({ number, text: text[i]! });
        continue;
      }
      const found = await extractImages(pdf, number, { format: "png" });
      if (found.length !== 1) return { refused: `Page ${number} is a scan in ${found.length === 0 ? "a form that can't be read" : `${found.length} pieces`}.` };
      pictures += 1;
      size += found[0]!.data.length;
      if (pictures > MOST_PICTURES) return { refused: `It has more than ${MOST_PICTURES} scanned pages.` };
      if (size > MOST_PICTURE_BYTES) return { refused: "Its scanned pages are too large." };
      pages.push({ number, picture: { type: "image/png", bytes: found[0]!.data } });
    }
    return { pages };
  } finally {
    await pdf.loadingTask.destroy();
  }
}
