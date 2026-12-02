import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PDFDocument } from "pdf-lib";
import { buildQrPdf, cardRect, cardSpecs, fitFontSize, matrixRects, moduleSize, pageCount, PAGE_H, PAGE_W, MM } from "./qr-pdf";
import { qrMatrix } from "./qr";

const grid = (rows: string[]) => rows.map((r) => [...r].map((c) => c === "#"));

describe("matrixRects", () => {
  it("makes one rectangle per run and merges identical runs stacked on each other", () => {
    const rects = matrixRects(grid(["##.#", "##.#", "...."]));
    expect(rects).toHaveLength(2);
    expect(rects).toContainEqual({ x: 0, y: 0, w: 2, h: 2 });
    expect(rects).toContainEqual({ x: 3, y: 0, w: 1, h: 2 });
  });
  it("does not merge runs of different width or with a gap between", () => {
    expect(matrixRects(grid(["##", "#.", "##"]))).toHaveLength(3);
    expect(matrixRects(grid(["#", ".", "#"]))).toHaveLength(2);
  });
  it("covers exactly the dark modules of a real code", () => {
    const m = qrMatrix("https://8balllounge.com.au/t/abcdefghij");
    const painted = m.map((row) => row.map(() => false));
    for (const r of matrixRects(m)) for (let y = r.y; y < r.y + r.h; y += 1) for (let x = r.x; x < r.x + r.w; x += 1) {
      expect(painted[y][x]).toBe(false);
      painted[y][x] = true;
    }
    expect(painted).toEqual(m);
  });
});

describe("qrMatrix", () => {
  it("is square with the finder pattern in the corner", () => {
    const m = qrMatrix("https://8balllounge.com.au/songs");
    expect(m.every((r) => r.length === m.length)).toBe(true);
    expect(m[0].slice(0, 7)).toEqual(Array(7).fill(true));
  });
});

describe("layout", () => {
  it("tiles the page 2x2 without overlap", () => {
    const rs = [0, 1, 2, 3].map(cardRect);
    expect(rs[0]).toEqual({ x: 0, y: PAGE_H / 2, w: PAGE_W / 2, h: PAGE_H / 2 });
    expect(rs[3]).toEqual({ x: PAGE_W / 2, y: 0, w: PAGE_W / 2, h: PAGE_H / 2 });
    expect(rs[1].x).toBe(rs[3].x);
    expect(rs[2].y).toBe(rs[3].y);
  });
  it("keeps the code at least 45 mm wide", () => {
    const m = qrMatrix("https://8balllounge.com.au/t/" + "x".repeat(32));
    expect(moduleSize(m.length, 72 * MM) * m.length).toBeGreaterThan(45 * MM);
  });
  it("counts pages", () => {
    expect([0, 1, 4, 5].map(pageCount)).toEqual([0, 1, 1, 2]);
  });
  it("shrinks text to fit but not below the floor", () => {
    const w = (s: string, z: number) => s.length * z;
    expect(fitFontSize("abcd", 100, 34, 16, w)).toBe(25);
    expect(fitFontSize("a".repeat(100), 100, 34, 16, w)).toBe(16);
  });
});

describe("cardSpecs", () => {
  const t = (name: string, sortOrder: number, active = true) => ({ name, publicToken: `token-${name}-0000`, active, sortOrder });
  it("skips inactive tables, orders by sortOrder, then a page of general cards", () => {
    const specs = cardSpecs([t("B", 2), t("A", 1), t("Z", 3, false)]);
    expect(specs.filter((s) => s.kind === "table").map((s) => (s.kind === "table" ? s.name : ""))).toEqual(["A", "B"]);
    expect(specs).toHaveLength(8);
    expect(specs.slice(4).every((s) => s.kind === "songs")).toBe(true);
    expect(specs[0].url).toBe("https://8balllounge.com.au/t/token-A-0000");
  });
});

describe("buildQrPdf", () => {
  it("makes one page per four cards", async () => {
    const logoPng = new Uint8Array(readFileSync("public/brand/logo.png"));
    const tables = Array.from({ length: 6 }, (_, i) => ({ name: `Table ${i + 1}`, publicToken: `tok${i}abcdefghij`, active: true, sortOrder: i }));
    const bytes = await buildQrPdf({ cards: cardSpecs(tables), logoPng });
    const doc = await PDFDocument.load(bytes);
    expect(doc.getPageCount()).toBe(3);
    const out = process.env.QR_SAMPLE_OUT;
    if (out) {
      mkdirSync(out, { recursive: true });
      writeFileSync(`${out}/sample.pdf`, bytes);
    }
  });
});
