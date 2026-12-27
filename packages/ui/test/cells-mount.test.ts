// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { type CellSpec, layoutCells, mountCells } from "../src/lib/wrapped/cells.ts";

const shares = [0.4, 0.2, 0.15, 0.1, 0.08, 0.07];
const fit = { x: 0, y: 0, w: 900, h: 700 };
const specs: CellSpec[] = [
  {
    fill: "#c2410c",
    ink: "#fff",
    label: "loadsheet/ui",
    share: "40%",
    fav: "data:image/png;base64,AA",
  },
  { fill: "#15803d", ink: "#fff", label: "docs", share: "20%", hatch: ["#000", 0.2] },
  { fill: "#2563eb", ink: "#fff", label: "a-very-long-project-name", share: "15%" },
  { fill: "#0e7490", ink: "#fff", label: "x", share: "10%" },
  { fill: "#4338ca", ink: "#fff", label: "ghost", share: "8%", ghost: true },
  { fill: "#b91c1c", ink: "#fff", label: "tail", share: "7%" },
];

let frames: FrameRequestCallback[] = [];
let clock = 0;
const settle = () => {
  for (let i = 0; frames.length && i < 600; i++) frames.shift()!((clock += 16));
};
// the mount counter is in every id, so a digest ignores it
// FNV-1a over the text: enough to tell two renders apart, and runs where node:crypto doesn't
const fnv = (s: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193) >>> 0;
  return h.toString(16).padStart(8, "0");
};
const digest = (svg: Element) => fnv(svg.outerHTML.replace(/wrapped-cells-\d+/g, "wrapped-cells"));

beforeEach(() => {
  frames = [];
  clock = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
  vi.stubGlobal("cancelAnimationFrame", () => {
    frames = [];
  });
  vi.spyOn(performance, "now").mockImplementation(() => clock);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mount(start: "grown" | "empty" | "flooded") {
  const parent = document.createElement("div");
  document.body.append(parent);
  const cells = mountCells(parent, {
    layout: layoutCells(shares, fit),
    cells: specs,
    unit: 1,
    stage: { w: 900, h: 700 },
    start,
  });
  return { parent, cells };
}

function mountPair() {
  const nodes = [
    { x: 100, y: 120, r: 90 },
    { x: 240, y: 120, r: 80 },
  ];
  return mountCells(document.body, {
    layout: { nodes, cam: { x: 0, y: 0, s: 1 } },
    unit: 1,
    stage: { w: 400, h: 300 },
    cells: specs.slice(0, 2),
    start: "empty",
  });
}

describe("mountCells", () => {
  it("stops a swell without removing the fading SVG", () => {
    const cells = mountPair();
    cells.swell(true, 500);
    expect(frames).toHaveLength(1);
    cells.stop();
    expect(frames).toHaveLength(0);
    expect(cells.svg.isConnected).toBe(true);
    cells.destroy();
    expect(cells.svg.isConnected).toBe(false);
  });

  it("draws isolated cells with arcs and switches to 32 curves when they touch", () => {
    const cells = mountPair();
    const path = cells.svg.querySelector(".shape")!;
    cells.size(0, true);
    settle();
    expect(path.getAttribute("d")).toBe("M10,120A90,90 0 1,0 190,120A90,90 0 1,0 10,120Z");
    cells.size(1, true);
    settle();
    for (const shape of cells.svg.querySelectorAll(".shape")) {
      const d = shape.getAttribute("d")!;
      expect(d.match(/C/g)).toHaveLength(32);
      expect(d).toMatch(/^M[\d., C-]+Z$/);
    }
    cells.destroy();
  });

  it("positions a label and chip once when they appear on a growing circle", () => {
    const cells = mountPair();
    const name = cells.svg.querySelector("tspan")!;
    const chip = cells.svg.querySelector(".chip")!;
    const labelWrites = vi.spyOn(name, "setAttribute");
    const chipWrites = vi.spyOn(chip, "setAttribute");
    const positions = () => chipWrites.mock.calls.filter(([key]) => key === "x" || key === "y");
    cells.size(0, true);
    for (let i = 0; i < 6; i++) frames.shift()!((clock += 16));
    expect(labelWrites).not.toHaveBeenCalled();
    expect(positions()).toEqual([]);
    settle();
    expect(labelWrites.mock.calls).toEqual([
      ["x", "100"],
      ["y", "119"],
    ]);
    expect(positions()).toEqual([
      ["x", "83"],
      ["y", "62"],
    ]);
    cells.destroy();
  });

  it("draws every cell grown, with a chip for the favicon and a label that fits", () => {
    const { parent, cells } = mount("grown");
    expect(parent.querySelector("svg")).toBe(cells.svg);
    expect(cells.count).toBe(specs.length);
    expect(cells.svg.classList.contains("flood")).toBe(false);
    expect(cells.svg.querySelectorAll("g.cell")).toHaveLength(specs.length);
    expect(cells.svg.querySelectorAll("path.shape")).toHaveLength(specs.length - 1);
    expect(cells.svg.querySelectorAll("rect.chip")).toHaveLength(1);
    expect(cells.svg.querySelectorAll("pattern")).toHaveLength(1);
    expect(digest(cells.svg)).toMatchInlineSnapshot(`"02ff8a46"`);
  });

  it("draws nothing at first when empty, and grows a cell on size()", () => {
    const { cells } = mount("empty");
    const first = cells.svg.querySelector<SVGGElement>("g.cell")!;
    expect(first.style.opacity).toBe("0");
    expect(digest(cells.svg)).toMatchInlineSnapshot(`"4b47d777"`);
    cells.size(0, true);
    settle();
    expect(first.style.opacity).toBe("");
    expect(digest(cells.svg)).toMatchInlineSnapshot(`"1047099e"`);
    cells.size(0, false);
    settle();
    expect(first.style.opacity).toBe("0");
  });

  it("floods only the ghosts under a membrane that covers the stage, then drains", () => {
    const { cells } = mount("flooded");
    expect(cells.svg.classList.contains("flood")).toBe(true);
    expect(digest(cells.svg)).toMatchInlineSnapshot(`"a09f06ad"`);
    const done = vi.fn();
    cells.swell(false, 200, done);
    settle();
    expect(done).toHaveBeenCalledTimes(1);
    expect(digest(cells.svg)).toMatchInlineSnapshot(`"72b00a0b"`);
    cells.swell(true, 200);
    settle();
    expect(digest(cells.svg)).toMatchInlineSnapshot(`"a09f06ad"`);
    cells.tint(false);
    expect(cells.svg.classList.contains("flood")).toBe(false);
  });

  it("measures each cell's distance from one, 0 to 1", () => {
    const { cells } = mount("grown");
    const d = cells.distances(0);
    expect(d[0]).toBe(0);
    expect(Math.max(...d)).toBe(1);
    expect(d).toMatchInlineSnapshot(`
      [
        0,
        1,
        0.9514449178970533,
        0.8893110227512764,
        0.8665048018053192,
        0.845909126310541,
      ]
    `);
  });

  it("measures no distances on an empty layout", () => {
    const cells = mountCells(document.createElement("div"), {
      layout: layoutCells([], fit),
      cells: [],
      unit: 1,
      stage: { w: 900, h: 700 },
      start: "grown",
    });
    expect(cells.distances(0)).toEqual([]);
  });

  it("highlights one cell and takes the highlight back", () => {
    const { cells } = mount("grown");
    const g = [...cells.svg.querySelectorAll("g.cell")];
    cells.highlight(2);
    expect(g.map((el) => el.classList.contains("hl"))).toEqual([
      false,
      false,
      true,
      false,
      false,
      false,
    ]);
    cells.highlight(null);
    expect(g.some((el) => el.classList.contains("hl"))).toBe(false);
  });

  it("gives each mount its own ids and removes its svg on destroy", () => {
    const a = mount("grown"),
      b = mount("grown");
    const ids = (el: Element) => [...el.querySelectorAll("[id]")].map((n) => n.id);
    expect(ids(a.cells.svg)[0]).not.toBe(ids(b.cells.svg)[0]);
    a.cells.destroy();
    expect(a.parent.querySelector("svg")).toBeNull();
    expect(b.parent.querySelector("svg")).toBe(b.cells.svg);
  });

  it("skips shape path redraws on swell frames when no cell radius changes", () => {
    const { cells } = mount("grown");
    const paths = [...cells.svg.querySelectorAll("path.shape")];
    const circles = [...cells.svg.querySelectorAll("circle")];
    let pathDWrites = 0;
    let circleRWrites = 0;
    for (const el of paths) {
      const orig = el.setAttribute.bind(el);
      vi.spyOn(el, "setAttribute").mockImplementation((name, value) => {
        if (name === "d") pathDWrites++;
        orig(name, value);
      });
    }
    for (const el of circles) {
      const orig = el.setAttribute.bind(el);
      vi.spyOn(el, "setAttribute").mockImplementation((name, value) => {
        if (name === "r") circleRWrites++;
        orig(name, value);
      });
    }
    cells.swell(true, 400);
    settle();
    expect(pathDWrites).toBe(0);
    expect(circleRWrites).toBeGreaterThan(0);

    cells.size(0, false);
    settle();
    expect(pathDWrites).toBeGreaterThan(0);
    cells.destroy();
  });

  it("skips path and membrane redraws for distant cells whose neighbours did not move", () => {
    const manyShares = Array.from({ length: 24 }, (_, i) => 1 / (i + 2));
    const manySpecs: CellSpec[] = manyShares.map((_, i) => ({
      fill: "#2563eb",
      ink: "#fff",
      label: `p${i}`,
      share: "4%",
    }));
    const parent = document.createElement("div");
    document.body.append(parent);
    const cells = mountCells(parent, {
      layout: layoutCells(manyShares, fit),
      cells: manySpecs,
      unit: 1,
      stage: { w: 900, h: 700 },
      start: "grown",
    });
    const dists = cells.distances(0);
    const farthest = dists.indexOf(Math.max(...dists));
    const farPath = cells.svg.querySelectorAll("path.shape")[farthest]!;
    const farRim = cells.svg.querySelectorAll(".rim circle")[farthest]!;
    let farDWrites = 0;
    let farRWrites = 0;
    const origD = farPath.setAttribute.bind(farPath);
    vi.spyOn(farPath, "setAttribute").mockImplementation((k, v) => {
      if (k === "d") farDWrites++;
      origD(k, v);
    });
    const origR = farRim.setAttribute.bind(farRim);
    vi.spyOn(farRim, "setAttribute").mockImplementation((k, v) => {
      if (k === "r") farRWrites++;
      origR(k, v);
    });

    cells.size(0, false);
    settle();
    expect(farDWrites).toBe(0);
    expect(farRWrites).toBe(0);
    cells.destroy();
    parent.remove();
  });
});
