import { describe, expect, it } from "vite-plus/test";
import { squarify, type Rect } from "../src/lib/squarify";

/** Exact reference of the original squarify implementation to verify bit-for-bit parity. */
function referenceSquarify<T extends { value: number }>(
  items: T[],
  x: number,
  y: number,
  w: number,
  h: number,
  ordered = false,
): Rect<T>[] {
  const out: Rect<T>[] = [];
  const list = items.filter((i) => i.value > 0);
  if (!ordered) list.sort((a, b) => b.value - a.value);
  const total = list.reduce((n, i) => n + i.value, 0);
  if (!total) return out;
  const scale = (w * h) / total;
  let rest = list.map((item) => ({ item, a: item.value * scale }));
  while (rest.length) {
    const short = Math.min(w, h);
    const worst = (r: typeof rest) => {
      const s = r.reduce((n, z) => n + z.a, 0);
      const mx = Math.max(...r.map((z) => z.a));
      const mn = Math.min(...r.map((z) => z.a));
      return Math.max((short * short * mx) / (s * s), (s * s) / (short * short * mn));
    };
    const row = [rest[0]!];
    let i = 1;
    while (i < rest.length && worst([...row, rest[i]!]) <= worst(row)) row.push(rest[i++]!);
    const s = row.reduce((n, z) => n + z.a, 0);
    if (w >= h) {
      const cw = s / h;
      let cy = y;
      for (const r of row) {
        const ch = r.a / cw;
        out.push({ item: r.item, x, y: cy, w: cw, h: ch });
        cy += ch;
      }
      x += cw;
      w -= cw;
    } else {
      const ch = s / w;
      let cx = x;
      for (const r of row) {
        const cw = r.a / ch;
        out.push({ item: r.item, x: cx, y, w: cw, h: ch });
        cx += cw;
      }
      y += ch;
      h -= ch;
    }
    rest = rest.slice(i);
  }
  return out;
}

function lcg(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function expectBitIdentical<T extends { value: number }>(
  items: T[],
  x: number,
  y: number,
  w: number,
  h: number,
  ordered = false,
) {
  const actual = squarify(items, x, y, w, h, ordered);
  const expected = referenceSquarify(items, x, y, w, h, ordered);
  expect(actual).toHaveLength(expected.length);
  for (let i = 0; i < expected.length; i++) {
    const a = actual[i]!;
    const e = expected[i]!;
    expect(a.item).toBe(e.item);
    expect(Object.is(a.x, e.x)).toBe(true);
    expect(Object.is(a.y, e.y)).toBe(true);
    expect(Object.is(a.w, e.w)).toBe(true);
    expect(Object.is(a.h, e.h)).toBe(true);
  }
}

describe("squarify", () => {
  it("matches the reference layout bit-for-bit across random and skewed inputs", () => {
    const rand = lcg(42);
    const boxes: [number, number, number, number][] = [
      [0, 0, 1000, 600],
      [12.5, 34.25, 320, 900],
      [0, 0, 500, 500],
      [10, 20, 1200, 80],
    ];
    for (const count of [1, 2, 7, 50, 250]) {
      const items = Array.from({ length: count }, (_, id) => ({
        id,
        value: Math.floor(rand() * 10_000) + rand(),
      }));
      for (const [x, y, w, h] of boxes) {
        expectBitIdentical(items, x, y, w, h, false);
        expectBitIdentical(items, x, y, w, h, true);
      }
    }
    // Extreme skew and equal values
    expectBitIdentical(
      [
        { id: 0, value: 1e9 },
        { id: 1, value: 1 },
        { id: 2, value: 1 },
        { id: 3, value: 500 },
      ],
      0,
      0,
      800,
      600,
      false,
    );
    expectBitIdentical(
      Array.from({ length: 64 }, (_, id) => ({ id, value: 42 })),
      0,
      0,
      640,
      480,
      false,
    );
  });

  it("handles empty, non-positive, and zero-area inputs identically", () => {
    expectBitIdentical([], 0, 0, 100, 100);
    expectBitIdentical([{ value: 0 }, { value: -5 }], 0, 0, 100, 100);
    expectBitIdentical([{ value: 10 }, { value: 0 }, { value: 20 }], 0, 0, 100, 100);
    expectBitIdentical([{ value: 10 }, { value: 20 }], 0, 0, 0, 100);
    expectBitIdentical([{ value: 10 }, { value: 20 }], 0, 0, 100, 0);
  });

  it("matches bit-for-bit on 1,000 items", () => {
    const rand = lcg(999);
    const items = Array.from({ length: 1000 }, (_, id) => ({
      id,
      value: Math.pow(rand(), 3) * 100_000 + 0.5,
    }));
    expectBitIdentical(items, 0, 0, 1280, 720, false);
    expectBitIdentical(items, 0, 0, 1280, 720, true);
  });
});
