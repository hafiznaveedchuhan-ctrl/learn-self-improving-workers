// Makes the sample invoice files, without a library: a PDF with text, or a picture of a page as a scanner or a phone makes it.
// The same input always gives the same bytes, so git shows when a file has really changed.
import { deflateSync } from "node:zlib";

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (bytes: Uint8Array) => (bytes.reduce((c, b) => crcTable[(c ^ b) & 255]! ^ (c >>> 8), 0xffffffff) ^ 0xffffffff) >>> 0;

/** One grey picture, a byte for each dot, from the top left. */
export interface Picture {
  width: number;
  height: number;
  dots: Uint8Array;
}
export function pngOf({ width, height, dots }: Picture): Buffer {
  const chunk = (type: string, data: Uint8Array) => {
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const [size, sum] = [Buffer.alloc(4), Buffer.alloc(4)];
    size.writeUInt32BE(data.length);
    sum.writeUInt32BE(crc(body));
    return Buffer.concat([size, body, sum]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, 0, 0, 0, 0], 8);
  const rows = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y++) rows.set(dots.subarray(y * width, (y + 1) * width), y * (width + 1) + 1);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", head), chunk("IDAT", deflateSync(rows, { level: 9 })), chunk("IEND", new Uint8Array())]);
}

/** A PDF of these pages. Each one is lines of text, or a picture that fills the page. */
export function pdfOf(pages: (string[] | Picture)[]): Buffer {
  const objects: Buffer[] = [];
  const add = (text: string, stream?: Uint8Array) => {
    objects.push(stream ? Buffer.concat([Buffer.from(`${text.replace(/>>$/, `/Length ${stream.length}>>`)}\nstream\n`, "latin1"), stream, Buffer.from("\nendstream")]) : Buffer.from(text, "latin1"));
    return objects.length;
  };
  add("<</Type/Catalog/Pages 2 0 R>>");
  add(""); // The list of pages, when their numbers are known.
  const font = add("<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>");
  const kids = pages.map((page) => {
    let resources = `/Font<</F1 ${font} 0 R>>`;
    let content: string;
    if (Array.isArray(page)) {
      content = page.map((line, i) => (line ? `BT /F1 11 Tf 56 ${780 - i * 18} Td (${line.replace(/[\\()]/g, "\\$&")}) Tj ET` : "")).join("\n");
    } else {
      const image = add(`<</Type/XObject/Subtype/Image/Width ${page.width}/Height ${page.height}/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/FlateDecode>>`, deflateSync(page.dots, { level: 9 }));
      resources = `/XObject<</Im1 ${image} 0 R>>`;
      content = "q 595 0 0 842 0 0 cm /Im1 Do Q";
    }
    const contents = add("<<>>", Buffer.from(content, "latin1"));
    return add(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Resources<<${resources}>>/Contents ${contents} 0 R>>`);
  });
  objects[1] = Buffer.from(`<</Type/Pages/Count ${kids.length}/Kids[${kids.map((k) => `${k} 0 R`).join(" ")}]>>`);
  const parts = [Buffer.from("%PDF-1.4\n%\xe2\xe3\xcf\xd3\n", "latin1")];
  let at = parts[0]!.length;
  const starts = objects.map((object, i) => {
    const start = at;
    const whole = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), object, Buffer.from("\nendobj\n")]);
    parts.push(whole);
    at += whole.length;
    return start;
  });
  parts.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${starts.map((s) => `${String(s).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${at}\n%%EOF\n`));
  return Buffer.concat(parts);
}

// The letters of a dot-matrix printer: seven rows of five dots, the highest bit on the left. It has capitals only.
const GLYPHS: Record<string, string> = {
  A: "0E11111F111111", B: "1E11111E11111E", C: "0E11101010110E", D: "1E11111111111E", E: "1F10101E10101F", F: "1F10101E101010", G: "0E11101713110F", H: "1111111F111111", I: "0E04040404040E", J: "0702020202120C",
  K: "11121418141211", L: "1010101010101F", M: "111B1515111111", N: "11191513111111", O: "0E11111111110E", P: "1E11111E101010", Q: "0E11111115120D", R: "1E11111E141211", S: "0F10100E01011E", T: "1F040404040404",
  U: "1111111111110E", V: "11111111110A04", W: "1111111515150A", X: "11110A040A1111", Y: "11110A04040404", Z: "1F01020408101F",
  0: "0E11131519110E", 1: "040C040404040E", 2: "0E11010204081F", 3: "1F02040201110E", 4: "02060A121F0202", 5: "1F101E0101110E", 6: "0608101E11110E", 7: "1F010204080808", 8: "0E11110E11110E", 9: "0E11110F01020C",
  ".": "00000000000C0C", ",": "000000000C0408", ":": "000C0C000C0C00", "-": "0000001F000000", "/": "00010204081000", "'": "0C040800000000", "(": "02040808080402", ")": "08040202020408", "&": "0C12140815120D", "+": "0004041F040400", "=": "00001F001F0000",
};
const [SCALE, WIDTH, HEIGHT] = [3, 1000, 1300];

/** How bad the paper is. */
export interface Damage {
  /** Seed of the noise. */
  seed: number;
  /** 0 is clean paper. 60 is a bad copy. */
  noise: number;
  /** How often each dot is mixed with its neighbours. */
  blur: number;
  /** The grey of the ink. 0 is black. */
  ink: number;
  /** Dots that a line sinks from the left edge to the right. */
  skew: number;
  /** A smear over some letters: line, first letter, number of letters. */
  smear?: [line: number, from: number, letters: number];
}
export function pictureOf(lines: string[], { seed, noise, blur, ink, skew, smear }: Damage): Picture {
  let dots = new Uint8Array(WIDTH * HEIGHT).fill(245);
  const set = (x: number, y: number, grey: number) => {
    const row = y + Math.round((x * skew) / WIDTH);
    if (x >= 0 && x < WIDTH && row >= 0 && row < HEIGHT) dots[row * WIDTH + x] = grey;
  };
  const [left, top, step, down] = [50, 60, 6 * SCALE, 11 * SCALE];
  lines.forEach((line, n) =>
    [...line.toUpperCase()].forEach((letter, i) => {
      const glyph = GLYPHS[letter];
      if (letter !== " " && !glyph) throw new Error(`The printer has no letter ${letter}.`);
      if (left + (i + 1) * step > WIDTH) throw new Error(`Too long for the paper: ${line}`);
      for (let r = 0; glyph && r < 7; r++)
        for (let c = 0; c < 5; c++)
          if (Number.parseInt(glyph.slice(r * 2, r * 2 + 2), 16) & (16 >> c)) for (let d = 0; d < SCALE * SCALE; d++) set(left + i * step + c * SCALE + (d % SCALE), top + n * down + r * SCALE + Math.floor(d / SCALE), ink);
    }),
  );
  if (smear) for (let x = left + smear[1] * step - 3; x < left + (smear[1] + smear[2]) * step; x++) for (let y = top + smear[0] * down - 3; y < top + smear[0] * down + 8 * SCALE; y++) if ((x * 7 + y * 13) % 11 < 9) set(x, y, ink + ((x * y) % 40));
  for (let n = 0; n < blur; n++) {
    const mixed = dots.slice();
    for (let y = 1; y < HEIGHT - 1; y++) for (let x = 1; x < WIDTH - 1; x++) {
      const i = y * WIDTH + x;
      mixed[i] = (dots[i]! * 2 + dots[i - 1]! + dots[i + 1]! + dots[i - WIDTH]! + dots[i + WIDTH]!) / 6;
    }
    dots = mixed;
  }
  let state = seed;
  for (let i = 0; noise > 0 && i < dots.length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    dots[i] = Math.max(0, Math.min(255, dots[i]! + ((state >>> 24) / 255 - 0.5) * noise));
  }
  return { width: WIDTH, height: HEIGHT, dots };
}
