/**
 * The QR codes as a print-ready A4 PDF, made in the browser (2x2 cards a page, cut marks).
 * The QR is drawn as filled rectangles, so it stays sharp at any print size.
 */
import { pdfSafe, sharePdf, wrapText } from "./day-close-pdf";
import { qrMatrix, type QrMatrix } from "./qr";
import { songsQrUrl, tableQrUrl } from "@/lib/site/qr";

export { sharePdf };

/** Modules of white round the code. The QR standard asks for 4. */
export const QUIET_ZONE = 4;
export const PAGE_W = 595.28;
export const PAGE_H = 841.89;
export const CARDS_PER_PAGE = 4;
/** 1 mm in points. */
export const MM = 72 / 25.4;

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * The dark modules as rectangles in module units (origin top-left, y down, quiet zone not
 * included): runs along a row, then runs of identical width stacked into one tall rectangle.
 * Fewer shapes, and no hairline gaps between neighbouring squares in a viewer.
 */
export function matrixRects(matrix: QrMatrix): Rect[] {
  const done: Rect[] = [];
  let open: Rect[] = [];
  for (const [y, row] of matrix.entries()) {
    const runs: Rect[] = [];
    for (let x = 0; x < row.length; x += 1) {
      if (!row[x]) continue;
      let w = 1;
      while (row[x + w]) w += 1;
      runs.push({ x, y, w, h: 1 });
      x += w;
    }
    const next: Rect[] = [];
    for (const run of runs) {
      const above = open.find((o) => o.x === run.x && o.w === run.w && o.y + o.h === y);
      if (above) {
        above.h += 1;
        next.push(above);
      } else next.push(run);
    }
    for (const o of open) if (!next.includes(o)) done.push(o);
    open = next;
  }
  return [...done, ...open];
}

/** The module size when a code of `modules` squares and its quiet zone fill `total` points. */
export const moduleSize = (modules: number, total: number): number => total / (modules + QUIET_ZONE * 2);

export type CardSpec = { kind: "table"; name: string; url: string } | { kind: "songs"; url: string };

/** One card per active table, in order, then a page of general cards. */
export function cardSpecs(tables: { name: string; publicToken: string; active: boolean; sortOrder: number }[], generalCopies = CARDS_PER_PAGE): CardSpec[] {
  const specs: CardSpec[] = tables
    .filter((t) => t.active)
    .sort((a, b) => a.sortOrder - b.sortOrder)
    .map((t) => ({ kind: "table", name: t.name, url: tableQrUrl(t.publicToken) }));
  // Pad the table cards to a full page so the general cards start on a fresh one.
  while (specs.length % CARDS_PER_PAGE !== 0) specs.push({ kind: "songs", url: songsQrUrl });
  for (let i = 0; i < generalCopies; i += 1) specs.push({ kind: "songs", url: songsQrUrl });
  return specs;
}

/**
 * Where each card goes on its page (y is from the bottom, as the PDF wants it): a 2x2 grid with
 * no margin, as the cut marks sit on the grid lines. Slot 0 is top left, 1 top right, 2 bottom left.
 */
export function cardRect(slot: number): Rect {
  const w = PAGE_W / 2;
  const h = PAGE_H / 2;
  const col = slot % 2;
  const row = Math.floor(slot / 2) % 2;
  return { x: col * w, y: PAGE_H - (row + 1) * h, w, h };
}

/** Table cards fill whole pages; the general ones follow on theirs. */
export const pageCount = (cards: number): number => Math.ceil(cards / CARDS_PER_PAGE);

/** The line under the code. */
export const TABLE_COPY = "Check your time or request a song.";
export const SONGS_COPY = "Scan to request a song.";
export const SONGS_HEADING = "Song requests";

/** Largest font size (down to `min`) at which `text` fits in `max` points. */
export function fitFontSize(text: string, max: number, start: number, min: number, width: (s: string, size: number) => number): number {
  let size = start;
  while (size > min && width(text, size) > max) size -= 1;
  return size;
}

export const qrPdfFilename = (date: string): string => `qr-codes-${date}.pdf`;

export interface QrPdfInput {
  cards: CardSpec[];
  /** logo.png (dark on transparent: for light backgrounds). */
  logoPng: Uint8Array;
  venue?: string;
}

export async function buildQrPdf({ cards, logoPng, venue = "8 Ball Lounge" }: QrPdfInput): Promise<Uint8Array> {
  const { PDFDocument, StandardFonts, rgb } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  doc.setTitle(pdfSafe(`${venue}: QR codes`));
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const logo = await doc.embedPng(logoPng);
  const orange = rgb(0xf4 / 255, 0x7b / 255, 0x20 / 255);
  const black = rgb(0, 0, 0);
  const ink = rgb(0.1, 0.1, 0.1);
  const mark = rgb(0.72, 0.72, 0.72);

  for (let p = 0; p < pageCount(cards.length); p += 1) {
    const page = doc.addPage([PAGE_W, PAGE_H]);
    // Cut marks: ticks at the page edges and a small cross in the middle.
    const t = 14;
    const line = (x1: number, y1: number, x2: number, y2: number) => page.drawLine({ start: { x: x1, y: y1 }, end: { x: x2, y: y2 }, thickness: 0.5, color: mark });
    line(PAGE_W / 2, 0, PAGE_W / 2, t);
    line(PAGE_W / 2, PAGE_H, PAGE_W / 2, PAGE_H - t);
    line(0, PAGE_H / 2, t, PAGE_H / 2);
    line(PAGE_W, PAGE_H / 2, PAGE_W - t, PAGE_H / 2);
    line(PAGE_W / 2 - t / 2, PAGE_H / 2, PAGE_W / 2 + t / 2, PAGE_H / 2);
    line(PAGE_W / 2, PAGE_H / 2 - t / 2, PAGE_W / 2, PAGE_H / 2 + t / 2);

    for (let slot = 0; slot < CARDS_PER_PAGE; slot += 1) {
      const card = cards[p * CARDS_PER_PAGE + slot];
      if (!card) continue;
      const r = cardRect(slot);
      const cx = r.x + r.w / 2;
      const top = r.y + r.h;

      // Orange bar across the top of the card.
      page.drawRectangle({ x: r.x + 22, y: top - 22, width: r.w - 44, height: 6, color: orange });

      const logoW = 118;
      const logoH = (logoW * logo.height) / logo.width;
      page.drawImage(logo, { x: cx - logoW / 2, y: top - 36 - logoH, width: logoW, height: logoH });

      const heading = card.kind === "table" ? pdfSafe(card.name) : SONGS_HEADING;
      const size = fitFontSize(heading, r.w - 50, 34, 16, (s, z) => bold.widthOfTextAtSize(s, z));
      const headingY = top - 36 - logoH - 14 - size * 0.8;
      page.drawText(heading, { x: cx - bold.widthOfTextAtSize(heading, size) / 2, y: headingY, size, font: bold, color: ink });

      // The code: 72 mm square including its quiet zone, white on the page.
      const matrix = qrMatrix(card.url);
      const total = 72 * MM;
      const m = moduleSize(matrix.length, total);
      const qx = cx - total / 2;
      const qTop = headingY - 14;
      page.drawRectangle({ x: qx, y: qTop - total, width: total, height: total, color: rgb(1, 1, 1) });
      for (const q of matrixRects(matrix)) {
        page.drawRectangle({
          x: qx + (q.x + QUIET_ZONE) * m,
          y: qTop - (q.y + QUIET_ZONE + q.h) * m,
          width: q.w * m,
          height: q.h * m,
          color: black,
        });
      }

      const copy = card.kind === "table" ? TABLE_COPY : SONGS_COPY;
      const copyY = qTop - total - 20;
      for (const [i, l] of wrapText(copy, r.w - 50, (s) => bold.widthOfTextAtSize(s, 13)).entries()) {
        page.drawText(l, { x: cx - bold.widthOfTextAtSize(l, 13) / 2, y: copyY - i * 16, size: 13, font: bold, color: orange });
      }
      const host = card.url.replace(/^https?:\/\//, "").replace(/\/t\/.*$/, "").replace(/\/songs$/, "");
      page.drawText(host, { x: cx - regular.widthOfTextAtSize(host, 8) / 2, y: r.y + 16, size: 8, font: regular, color: rgb(0.45, 0.45, 0.45) });
    }
  }
  return doc.save();
}
