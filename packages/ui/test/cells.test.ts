import { describe, expect, it } from "vite-plus/test";
import { layoutCells } from "../src/lib/wrapped/cells.ts";

const shares = [0.31, 0.18, 0.12, 0.09, 0.07, 0.05, 0.04, 0.03, 0.03, 0.02, 0.02, 0.04];
const fit = { x: 600, y: 0, w: 840, h: 900 };

describe("layoutCells", () => {
  const L = layoutCells(shares, fit);

  it("gives a bigger share a bigger cell", () => {
    expect(L.nodes[0]!.r).toBeGreaterThan(L.nodes[1]!.r);
    expect(L.nodes[1]!.r).toBeGreaterThan(L.nodes[2]!.r);
  });

  it("keeps the hard cell a whole circle, so a round block can stand in for it", () => {
    const a = L.nodes[0]!;
    for (const b of L.nodes.slice(1))
      expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(a.r + b.r);
  });

  it("fits the cluster inside the box", () => {
    const { s, x, y } = L.cam;
    for (const n of L.nodes) {
      expect(x + (n.x - n.r) * s).toBeGreaterThanOrEqual(fit.x);
      expect(x + (n.x + n.r) * s).toBeLessThanOrEqual(fit.x + fit.w);
      expect(y + (n.y - n.r) * s).toBeGreaterThanOrEqual(fit.y);
      expect(y + (n.y + n.r) * s).toBeLessThanOrEqual(fit.y + fit.h);
    }
  });

  it("lays out the same data the same way every time", () => {
    expect(layoutCells(shares, fit)).toEqual(L);
  });

  it("keeps hard-cell separation and box fit on larger clusters", () => {
    for (const n of [25, 37]) {
      const raw = Array.from({ length: n }, (_, i) => 1 / (i + 1.5) ** 1.15);
      const sum = raw.reduce((a, b) => a + b, 0);
      const values = raw.map((v) => v / sum);
      const layout = layoutCells(values, fit);
      expect(layout.nodes).toHaveLength(n);
      const hard = layout.nodes[0]!;
      for (const other of layout.nodes.slice(1)) {
        expect(Math.hypot(hard.x - other.x, hard.y - other.y)).toBeGreaterThan(hard.r + other.r);
      }
      const { s, x, y } = layout.cam;
      for (const node of layout.nodes) {
        expect(x + (node.x - node.r) * s).toBeGreaterThanOrEqual(fit.x);
        expect(x + (node.x + node.r) * s).toBeLessThanOrEqual(fit.x + fit.w);
        expect(y + (node.y - node.r) * s).toBeGreaterThanOrEqual(fit.y);
        expect(y + (node.y + node.r) * s).toBeLessThanOrEqual(fit.y + fit.h);
      }
      expect(layoutCells(values, fit)).toEqual(layout);
    }
  });
});
