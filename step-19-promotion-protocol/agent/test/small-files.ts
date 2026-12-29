// Small files for the tests: a PDF with text, a PDF with one grey picture, and a PNG's first bytes.
/** A picture may claim to be larger than its bytes: that is how a small file fills a memory. */
export type PdfPage = { lines: string[]; hidden?: boolean } | { grey: [width: number, height: number]; lines?: string[] };

export function pdf(pages: PdfPage[]): Uint8Array {
  const objects: string[] = ["<< /Type /Catalog /Pages 2 0 R >>", "", "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"];
  const kids: number[] = [];
  const add = (body: string) => objects.push(body);
  const stream = (dict: string, body: string) => add(`<< ${dict} /Length ${body.length} >>\nstream\n${body}\nendstream`);
  for (const page of pages) {
    const words = (page.lines ?? []).map((l, i) => `BT /F1 12 Tf ${"grey" in page || page.hidden ? "3 Tr " : ""}1 0 0 1 50 ${750 - i * 20} Tm (${l.replace(/[()\\]/g, "\\$&")}) Tj ET`).join("\n");
    const image = "grey" in page ? stream(`/Type /XObject /Subtype /Image /Width ${page.grey[0]} /Height ${page.grey[1]} /ColorSpace /DeviceGray /BitsPerComponent 8`, "z".repeat(Math.min(2000, page.grey[0] * page.grey[1]))) : 0;
    const content = stream("", `${image ? "q 600 0 0 800 0 0 cm /Im1 Do Q\n" : ""}${words}`);
    kids.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Contents ${content} 0 R /Resources << /Font << /F1 3 0 R >> ${image ? `/XObject << /Im1 ${image} 0 R >>` : ""} >> >>`));
  }
  objects[1] = `<< /Type /Pages /Count ${kids.length} /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] >>`;
  let out = "%PDF-1.4\n";
  const at = objects.map((body, i) => {
    const start = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return start;
  });
  const table = out.length;
  out += `xref\n0 ${at.length + 1}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${at.length + 1} /Root 1 0 R >>\nstartxref\n${table}\n%%EOF`;
  return new TextEncoder().encode(out);
}
export const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

export const INVOICE = [
  "Indus Rice Mills", "Invoice", "Invoice no: IRM-2041", "Your order: PO-1001", "Date: 2026-12-02", "Due date: 2027-01-01", "Currency: PKR",
  "Product | Quantity | Unit price | Amount", "rice-5kg | 80 | 1,650.00 | 132,000.00", "TOTAL: 132,000.00",
];
