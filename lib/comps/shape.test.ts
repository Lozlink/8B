import { describe, expect, it } from "vitest";
import { BracketError, buildBracket, matchCode, playerLimits, roundName, shuffle } from "./index";
import type { BracketErrorCode, CompFormat } from "./index";
import { deepFreeze, describeShape, key, seeded } from "./bracket-fixture";
import { seedOrder } from "./shape";

function expectBracketError(fn: () => unknown, code: BracketErrorCode): void {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(BracketError);
    expect((e as BracketError).code).toBe(code);
    return;
  }
  throw new Error(`expected BracketError(${code})`);
}

const EIGHT_W = [
  "W1-1: s1 v s8",
  "W1-2: s4 v s5",
  "W1-3: s2 v s7",
  "W1-4: s3 v s6",
  "W2-1: W(W1-1) v W(W1-2)",
  "W2-2: W(W1-3) v W(W1-4)",
];

describe("seed positions", () => {
  it("are the standard order: 1v8, 4v5, 2v7, 3v6 for 8", () => {
    expect(seedOrder(2)).toEqual([1, 2]);
    expect(seedOrder(4)).toEqual([1, 4, 2, 3]);
    expect(seedOrder(8)).toEqual([1, 8, 4, 5, 2, 7, 3, 6]);
    expect(seedOrder(16)).toEqual([1, 16, 8, 9, 4, 13, 5, 12, 2, 15, 7, 10, 3, 14, 6, 11]);
  });

  it("pair every seed with its mirror, top seed on side a, at every size", () => {
    for (let size = 4; size <= 64; size *= 2) {
      const order = seedOrder(size);
      expect([...order].sort((x, y) => x - y)).toEqual(Array.from({ length: size }, (_, i) => i + 1));
      for (let i = 0; i < size; i += 2) {
        expect(order[i] + order[i + 1]).toBe(size + 1);
        expect(order[i]).toBeLessThan(order[i + 1]);
      }
    }
  });
});

describe("buildBracket — single elimination, by hand", () => {
  it("n = 3 and n = 4: two semi-finals and a final", () => {
    const shape = ["W1-1: s1 v s4", "W1-2: s2 v s3", "W2-1: W(W1-1) v W(W1-2) final"];
    for (const players of [3, 4]) {
      const b = buildBracket({ players, format: "single", gfReset: true });
      expect(b).toMatchObject({ format: "single", players, size: 4, gfReset: false });
      expect(describeShape(b)).toEqual(shape);
    }
  });

  it("n = 5 and n = 8: quarter-finals, semi-finals, final", () => {
    const shape = [...EIGHT_W, "W3-1: W(W2-1) v W(W2-2) final"];
    for (const players of [5, 8]) {
      const b = buildBracket({ players, format: "single", gfReset: false });
      expect(b.size).toBe(8);
      expect(describeShape(b)).toEqual(shape);
    }
  });

  it("names the rounds from the final back", () => {
    const b8 = buildBracket({ players: 8, format: "single", gfReset: false });
    expect(["W1-1", "W2-1", "W3-1"].map((c) => roundName(b8, key(c)))).toEqual(["Quarter-final", "Semi-final", "Final"]);
    const b4 = buildBracket({ players: 3, format: "single", gfReset: false });
    expect(["W1-2", "W2-1"].map((c) => roundName(b4, key(c)))).toEqual(["Semi-final", "Final"]);
    const b64 = buildBracket({ players: 40, format: "single", gfReset: false });
    expect([1, 2, 3, 4, 5, 6].map((r) => roundName(b64, { bracket: "W", round: r, slot: 1 }))).toEqual([
      "Round 1",
      "Round 2",
      "Round 3",
      "Quarter-final",
      "Semi-final",
      "Final",
    ]);
  });
});

describe("buildBracket — double elimination, by hand", () => {
  it("n = 4: L1 is the W1 losers, the winners' final loser drops into the losers' final", () => {
    const b = buildBracket({ players: 4, format: "double", gfReset: true });
    expect(b).toMatchObject({ format: "double", players: 4, size: 4, gfReset: true });
    expect(describeShape(b)).toEqual([
      "W1-1: s1 v s4",
      "W1-2: s2 v s3",
      "W2-1: W(W1-1) v W(W1-2)",
      "L1-1: L(W1-1) v L(W1-2)",
      "L2-1: W(L1-1) v L(W2-1)",
      "GF1-1: W(W2-1) v W(L2-1) final",
      "GF2-1: L(GF1-1) v W(GF1-1) final",
    ]);
  });

  it("n = 5, 6, 8: W2 losers drop in reversed, so they don't meet the half they came from", () => {
    const shape = [
      ...EIGHT_W,
      "W3-1: W(W2-1) v W(W2-2)",
      "L1-1: L(W1-1) v L(W1-2)",
      "L1-2: L(W1-3) v L(W1-4)",
      "L2-1: W(L1-1) v L(W2-2)",
      "L2-2: W(L1-2) v L(W2-1)",
      "L3-1: W(L2-1) v W(L2-2)",
      "L4-1: W(L3-1) v L(W3-1)",
      "GF1-1: W(W3-1) v W(L4-1) final",
      "GF2-1: L(GF1-1) v W(GF1-1) final",
    ];
    for (const players of [5, 6, 8]) {
      expect(describeShape(buildBracket({ players, format: "double", gfReset: true }))).toEqual(shape);
    }
  });

  it("n = 16: W2 losers reversed, W3 losers in order, the winners' final loser into the losers' final", () => {
    const lines = describeShape(buildBracket({ players: 16, format: "double", gfReset: true }));
    const losers = lines.filter((l) => l.startsWith("L"));
    expect(losers).toEqual([
      "L1-1: L(W1-1) v L(W1-2)",
      "L1-2: L(W1-3) v L(W1-4)",
      "L1-3: L(W1-5) v L(W1-6)",
      "L1-4: L(W1-7) v L(W1-8)",
      "L2-1: W(L1-1) v L(W2-4)",
      "L2-2: W(L1-2) v L(W2-3)",
      "L2-3: W(L1-3) v L(W2-2)",
      "L2-4: W(L1-4) v L(W2-1)",
      "L3-1: W(L2-1) v W(L2-2)",
      "L3-2: W(L2-3) v W(L2-4)",
      "L4-1: W(L3-1) v L(W3-1)",
      "L4-2: W(L3-2) v L(W3-2)",
      "L5-1: W(L4-1) v W(L4-2)",
      "L6-1: W(L5-1) v L(W4-1)",
    ]);
  });

  it("without a reset there is no GF round 2", () => {
    const b = buildBracket({ players: 6, format: "double", gfReset: false });
    expect(b.gfReset).toBe(false);
    expect(describeShape(b).filter((l) => l.startsWith("GF"))).toEqual(["GF1-1: W(W3-1) v W(L4-1) final"]);
  });

  it("names the rounds on each side", () => {
    const b = buildBracket({ players: 8, format: "double", gfReset: true });
    expect(b.matches.map((m) => roundName(b, m.key))).toEqual([
      ...Array(4).fill("Winners' quarter-final"),
      ...Array(2).fill("Winners' semi-final"),
      "Winners' final",
      "Losers' round 1",
      "Losers' round 1",
      "Losers' round 2",
      "Losers' round 2",
      "Losers' round 3",
      "Losers' final",
      "Grand final",
      "Grand final (reset)",
    ]);
    const big = buildBracket({ players: 33, format: "double", gfReset: true });
    expect(roundName(big, key("W1-1"))).toBe("Winners' round 1");
    expect(roundName(big, key("W3-1"))).toBe("Winners' round 3");
    expect(roundName(big, key("L9-1"))).toBe("Losers' round 9");
    expect(roundName(big, key("L10-1"))).toBe("Losers' final");
  });
});

describe("buildBracket — every size", () => {
  const cases: { format: CompFormat; gfReset: boolean }[] = [
    { format: "single", gfReset: false },
    { format: "single", gfReset: true },
    { format: "double", gfReset: true },
    { format: "double", gfReset: false },
  ];

  for (const { format, gfReset } of cases) {
    it(`${format}${format === "double" ? `, reset ${gfReset ? "on" : "off"}` : ""}: counts, order, keys`, () => {
      const { min, max } = playerLimits(format);
      for (let n = min; n <= max; n++) {
        const b = buildBracket({ players: n, format, gfReset });
        let size = 1;
        while (size < n) size *= 2;
        const k = Math.log2(size);
        expect(b.size).toBe(size);
        expect(b.gfReset).toBe(format === "double" && gfReset);

        const codes = b.matches.map((m) => matchCode(m.key));
        expect(new Set(codes).size).toBe(codes.length);
        // Within the database's limits.
        for (const m of b.matches) {
          expect(m.key.round).toBeGreaterThanOrEqual(1);
          expect(m.key.round).toBeLessThanOrEqual(12);
          expect(m.key.slot).toBeGreaterThanOrEqual(1);
          expect(m.key.slot).toBeLessThanOrEqual(32);
        }

        // Every match after every match that feeds it, and every feeder is in the bracket.
        const position = new Map(codes.map((c, i) => [c, i]));
        b.matches.forEach((m, i) => {
          for (const src of [m.a, m.b]) {
            if (src.kind === "seed") {
              expect(m.key).toMatchObject({ bracket: "W", round: 1 });
              continue;
            }
            const at = position.get(matchCode(src.of));
            expect(at).toBeDefined();
            expect(at as number).toBeLessThan(i);
          }
        });

        // Each seed once; no bye v bye in round 1.
        const seeds = b.matches.flatMap((m) => [m.a, m.b]).flatMap((s) => (s.kind === "seed" ? [s.seed] : []));
        expect([...seeds].sort((x, y) => x - y)).toEqual(Array.from({ length: size }, (_, i) => i + 1));
        for (const m of b.matches.filter((x) => x.key.bracket === "W" && x.key.round === 1)) {
          const byes = [m.a, m.b].filter((s) => s.kind === "seed" && s.seed > n).length;
          expect(byes).toBeLessThan(2);
        }

        // Every match's winner and loser go to at most one place each, and only the decider goes nowhere.
        const winnersTo = new Map<string, number>();
        const losersTo = new Map<string, number>();
        for (const m of b.matches) {
          for (const src of [m.a, m.b]) {
            if (src.kind === "seed") continue;
            const map = src.kind === "winner" ? winnersTo : losersTo;
            map.set(matchCode(src.of), (map.get(matchCode(src.of)) ?? 0) + 1);
          }
        }
        for (const c of codes) {
          expect(winnersTo.get(c) ?? 0).toBeLessThanOrEqual(1);
          expect(losersTo.get(c) ?? 0).toBeLessThanOrEqual(1);
        }

        const count = (side: string) => b.matches.filter((m) => m.key.bracket === side).length;
        expect(count("W")).toBe(size - 1);
        if (format === "single") {
          expect(count("L") + count("GF")).toBe(0);
          expect(b.matches.filter((m) => m.final).map((m) => matchCode(m.key))).toEqual([`W${k}-1`]);
        } else {
          expect(count("L")).toBe(size - 2);
          expect(Math.max(...b.matches.filter((m) => m.key.bracket === "L").map((m) => m.key.round))).toBe(2 * (k - 1));
          expect(b.matches.filter((m) => m.final).map((m) => matchCode(m.key))).toEqual(
            gfReset ? ["GF1-1", "GF2-1"] : ["GF1-1"],
          );
          // Every W loser goes to the losers' bracket.
          for (const m of b.matches.filter((x) => x.key.bracket === "W")) expect(losersTo.get(matchCode(m.key))).toBe(1);
        }
      }
    });
  }

  it("is deterministic and returns fresh objects", () => {
    const a = buildBracket({ players: 37, format: "double", gfReset: true });
    const b = buildBracket({ players: 37, format: "double", gfReset: true });
    expect(a).toEqual(b);
    expect(a.matches).not.toBe(b.matches);
  });
});

describe("buildBracket — bad player counts", () => {
  it.each([
    [2, "single"],
    [65, "single"],
    [3, "double"],
    [65, "double"],
    [0, "single"],
    [-4, "double"],
    [7.5, "single"],
    [Number.NaN, "double"],
  ] as const)("%s players, %s elimination", (players, format) => {
    expectBracketError(() => buildBracket({ players, format, gfReset: true }), "bad_players");
  });

  it("an unknown format", () => {
    expectBracketError(() => buildBracket({ players: 8, format: "swiss" as CompFormat, gfReset: true }), "bad_players");
  });

  it("the limits", () => {
    expect(playerLimits("single")).toEqual({ min: 3, max: 64 });
    expect(playerLimits("double")).toEqual({ min: 4, max: 64 });
  });
});

describe("roundName / matchCode", () => {
  it("matchCode is bracket, round, slot", () => {
    expect(matchCode({ bracket: "W", round: 1, slot: 3 })).toBe("W1-3");
    expect(matchCode({ bracket: "GF", round: 2, slot: 1 })).toBe("GF2-1");
  });

  it("refuses a match the bracket doesn't have", () => {
    const b = buildBracket({ players: 8, format: "single", gfReset: false });
    expectBracketError(() => roundName(b, key("L1-1")), "unknown_match");
    expectBracketError(() => roundName(b, key("W4-1")), "unknown_match");
    expectBracketError(() => roundName(b, key("W1-5")), "unknown_match");
    const d = buildBracket({ players: 8, format: "double", gfReset: false });
    expectBracketError(() => roundName(d, key("GF2-1")), "unknown_match");
  });
});

describe("shuffle", () => {
  const items = deepFreeze(Array.from({ length: 30 }, (_, i) => `p${i + 1}`));

  it("is a permutation and leaves the input alone", () => {
    const out = shuffle(items, seeded(7));
    expect(out).not.toBe(items);
    expect([...out].sort()).toEqual([...items].sort());
  });

  it("is deterministic for a given random source, and different sources differ", () => {
    expect(shuffle(items, seeded(42))).toEqual(shuffle(items, seeded(42)));
    expect(shuffle(items, seeded(42))).not.toEqual(shuffle(items, seeded(43)));
  });

  it("is Fisher–Yates: random() = 0 every time rotates in a known way", () => {
    // i = 3 swaps with 0, then i = 2 with 0, then i = 1 with 0.
    expect(shuffle([1, 2, 3, 4], () => 0)).toEqual([2, 3, 4, 1]);
    // Close to 1 always picks j = i: nothing moves.
    expect(shuffle([1, 2, 3, 4], () => 0.999999)).toEqual([1, 2, 3, 4]);
  });

  it("copes with a source that returns 1 or nonsense", () => {
    expect([...shuffle([1, 2, 3, 4], () => 1)].sort()).toEqual([1, 2, 3, 4]);
    expect([...shuffle([1, 2, 3, 4], () => Number.NaN)].sort()).toEqual([1, 2, 3, 4]);
    expect(shuffle([], () => 0.5)).toEqual([]);
  });

  it("puts every item in every place about equally often", () => {
    const random = seeded(1);
    const counts = Array.from({ length: 4 }, () => [0, 0, 0, 0]);
    for (let t = 0; t < 8000; t++) shuffle([0, 1, 2, 3], random).forEach((v, i) => counts[v][i]++);
    for (const row of counts) for (const c of row) expect(Math.abs(c - 2000)).toBeLessThan(200);
  });
});
