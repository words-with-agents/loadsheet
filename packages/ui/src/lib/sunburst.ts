import type { Sheet, Usage } from "@loadsheet/schema";
import { costOn, isDead, itemName, lastSegment, projectOf } from "./report";

/** A ring of the sunburst: harness, project or skill. */
export type Ring = "h" | "p" | "s";

/** Skill calls of one skill in one project through one harness, summed over every day and thread. */
export interface SkillLink {
  h: string;
  p: string;
  /** The skill's id, `skill:<name>`. */
  s: string;
  n: number;
}

/** An arc in partition units: angles in radians from 12 o'clock, rings in depths (1 is the innermost ring). */
export interface Arc {
  x0: number;
  x1: number;
  y0: number;
  y1: number;
}

export interface SunNode extends Arc {
  /** The ids of its path from the centre, joined by `keyOf`; empty for the root. Opaque: names may hold any character. */
  key: string;
  ring: Ring;
  id: string;
  depth: number;
  value: number;
  /** The harness it is coloured by: its own, an ancestor's, or the one with most calls under it. */
  harness: string;
  parent?: SunNode;
  children: SunNode[];
}

/** @internal */
export const TAU = Math.PI * 2;

const skillLinksCache = new WeakMap<Usage, SkillLink[]>();

/** Every skill call in the usage, summed by harness, project and skill. */
export function skillLinks(usage: Usage | undefined): SkillLink[] {
  if (!usage) return [];
  const cached = skillLinksCache.get(usage);
  if (cached) return cached;
  const by = new Map<string, SkillLink>();
  for (const cell of usage.skills ?? []) {
    if (!cell.calls) continue;
    const p = projectOf(cell.project);
    const key = `${cell.harness}\u0000${p}\u0000${cell.item}`;
    const known = by.get(key);
    if (known) known.n += cell.calls;
    else by.set(key, { h: cell.harness, p, s: cell.item, n: cell.calls });
  }
  const out = [...by.values()];
  skillLinksCache.set(usage, out);
  return out;
}

/**
 * A node's key from the ids of its path.
 * @internal
 */
export const keyOf = (ids: readonly string[]) => ids.join("\u0000");

/**
  What an arc reads as: the harness's name is set by the caller, a skill by its name, a project by its repo, or by
  its full `owner/repo` when `full` (two owners can have a repo of the same name).
*/
export const ringLabel = (
  ring: Ring,
  id: string,
  harnessName: (h: string) => string,
  full = false,
) => (ring === "h" ? harnessName(id) : ring === "p" ? (full ? id : lastSegment(id)) : itemName(id));

const childIndex = new WeakMap<SunNode, Map<string, SunNode>>();

/**
  The links as a partitioned tree, rings in `order` from the centre out: each node's arc spans its share of its
  parent's calls, biggest first, and sits one ring further out.
*/
export function sunTree(links: readonly SkillLink[], order: readonly [Ring, ...Ring[]]): SunNode {
  const root: SunNode = {
    key: "",
    ring: order[0],
    id: "",
    depth: 0,
    value: 0,
    harness: "",
    children: [],
    x0: 0,
    x1: TAU,
    y0: 0,
    y1: 1,
  };
  const hDepth = order.indexOf("h");
  const byHarness = new Map<SunNode, Map<string, number>>();
  for (const link of links) {
    let node = root;
    node.value += link.n;
    for (const [depth, ring] of order.entries()) {
      const id = link[ring];
      let map = childIndex.get(node);
      if (!map) {
        map = new Map<string, SunNode>();
        childIndex.set(node, map);
      }
      let child = map.get(id);
      if (!child) {
        child = {
          key: node.key ? keyOf([node.key, id]) : id,
          ring,
          id,
          depth: depth + 1,
          value: 0,
          harness: "",
          parent: node,
          children: [],
          x0: 0,
          x1: 0,
          y0: depth + 1,
          y1: depth + 2,
        };
        map.set(id, child);
        node.children.push(child);
      }
      child.value += link.n;
      // A node at or under the harness ring takes that harness; one above it takes the busiest harness under it.
      if (hDepth >= 0 && depth >= hDepth) {
        child.harness = link.h;
      } else {
        let counts = byHarness.get(child);
        if (!counts) {
          counts = new Map<string, number>();
          byHarness.set(child, counts);
        }
        counts.set(link.h, (counts.get(link.h) ?? 0) + link.n);
      }
      node = child;
    }
  }
  for (const [node, counts] of byHarness) {
    // The busiest harness; on a tie, the first by name.
    let bestH = "";
    let bestN = -Infinity;
    let first = true;
    for (const [h, n] of counts) {
      if (first || n > bestN || (n === bestN && h < bestH)) {
        first = false;
        bestH = h;
        bestN = n;
      }
    }
    node.harness = bestH;
  }
  const place = (node: SunNode) => {
    node.children.sort((a, b) => b.value - a.value || (a.id < b.id ? -1 : +(a.id > b.id)));
    let at = node.x0;
    for (const child of node.children) {
      child.x0 = at;
      at += node.value ? ((node.x1 - node.x0) * child.value) / node.value : 0;
      child.x1 = at;
      place(child);
    }
  };
  place(root);
  return root;
}

/** Every node but the root, outer rings after inner ones in each subtree. */
export const descendants = (root: SunNode): SunNode[] => {
  const out: SunNode[] = [];
  const walk = (n: SunNode) => {
    for (const c of n.children) {
      out.push(c);
      walk(c);
    }
  };
  walk(root);
  return out;
};

/** The nodes from the centre out to `node`, the root left out. */
export const pathTo = (node: SunNode): SunNode[] => {
  const out: SunNode[] = [];
  for (let n: SunNode | undefined = node; n?.depth; n = n.parent) out.unshift(n);
  return out;
};

export function findNode(root: SunNode, key: string | null): SunNode {
  if (!key) return root;
  let node = root;
  for (const id of key.split("\u0000")) {
    if (!node.children.length) return root;
    const map = childIndex.get(node);
    const next = map ? map.get(id) : node.children.find((c) => c.id === id);
    if (!next) return root;
    node = next;
  }
  return node;
}

/** `node`'s arc when `focus` fills the circle: its subtree spread over the full turn, its ring the innermost. */
export function arcIn(node: SunNode, focus: SunNode): Arc {
  const span = focus.x1 - focus.x0 || 1;
  const clamp = (x: number) => Math.max(0, Math.min(1, (x - focus.x0) / span)) * TAU;
  return {
    x0: clamp(node.x0),
    x1: clamp(node.x1),
    y0: Math.max(0, node.y0 - focus.depth),
    y1: Math.max(0, node.y1 - focus.depth),
  };
}

/** How far out each ring boundary sits, as a share of the radius, when `rings` rings show. */
export const stopsFor = (rings: number): number[] =>
  rings >= 3 ? [0, 0.3, 0.48, 0.72, 1] : rings === 2 ? [0, 0.34, 0.64, 1, 1] : [0, 0.34, 1, 1, 1];

/** The radius of ring depth `y` (fractions in between) for a chart of radius `rad`. */
export const radiusAt = (stops: readonly number[], rad: number, y: number) => {
  const i = Math.max(0, Math.min(3, Math.floor(y)));
  const f = Math.min(1, y - i);
  return rad * (stops[i]! + (stops[i + 1]! - stops[i]!) * f);
};

/** Whether an arc shows: inside the three rings and wider than nothing. */
export const shows = (c: Arc) => c.y1 <= 4 && c.y0 >= 1 && c.x1 > c.x0 + 1e-6;

const round = (v: number) => Math.round(v * 100) / 100;
const pt = (r: number, a: number) => `${round(r * Math.sin(a))},${round(-r * Math.cos(a))}`;
const ring = (r: number, sweep: 0 | 1) =>
  `M${pt(r, 0)}A${r},${r} 0 1 ${sweep} ${pt(r, Math.PI)}A${r},${r} 0 1 ${sweep} ${pt(r, 0)}`;

/** The SVG path of a ring sector, with `pad` px of gap at each side. */
export function sectorPath(x0: number, x1: number, r0: number, r1: number, pad = 0.75): string {
  if (r1 <= r0 || x1 <= x0) return "";
  if (x1 - x0 >= TAU - 1e-6) {
    return `${ring(r1, 1)}${r0 > 0 ? ring(r0, 0) : ""}Z`;
  }
  const quarter = (x1 - x0) / 4;
  const outer = Math.min(quarter, pad / r1);
  const a0 = x0 + outer;
  const a1 = x1 - outer;
  const large = a1 - a0 > Math.PI ? 1 : 0;
  let d = `M${pt(r1, a0)}A${r1},${r1} 0 ${large} 1 ${pt(r1, a1)}`;
  if (r0 > 0) {
    const inner = Math.min(quarter, pad / r0);
    const b0 = x0 + inner;
    const b1 = x1 - inner;
    d += `L${pt(r0, b1)}A${r0},${r0} 0 ${b1 - b0 > Math.PI ? 1 : 0} 0 ${pt(r0, b0)}`;
  } else d += "L0,0";
  return `${d}Z`;
}

export const lerpArc = (a: Arc, b: Arc, t: number): Arc => ({
  x0: a.x0 + (b.x0 - a.x0) * t,
  x1: a.x1 + (b.x1 - a.x1) * t,
  y0: a.y0 + (b.y0 - a.y0) * t,
  y1: a.y1 + (b.y1 - a.y1) * t,
});

/** Where an arc's label goes, and the label cut to fit; undefined when the arc has no room for one. */
export function labelOf(
  text: string,
  c: Arc,
  r: (y: number) => number,
): { transform: string; text: string; inner: boolean } | undefined {
  if (!shows(c)) return undefined;
  const inner = c.y0 < 1.5;
  const mid = r((c.y0 + c.y1) / 2);
  const depth = r(c.y1) - r(c.y0);
  const width = (c.x1 - c.x0) * mid;
  if (depth <= 14 || width <= (inner ? 40 : 16)) return undefined;
  // The innermost ring reads along the arc when it is wider than deep; the others read outwards.
  const along = inner && width > depth;
  const deg = (((c.x0 + c.x1) / 2) * 180) / Math.PI;
  const transform = along
    ? `rotate(${deg.toFixed(2)}) translate(0,${(-mid).toFixed(2)}) rotate(${deg > 90 && deg < 270 ? 180 : 0})`
    : `rotate(${(deg - 90).toFixed(2)}) translate(${mid.toFixed(2)},0) rotate(${deg > 180 ? 180 : 0})`;
  const room =
    (along ? Math.min(width, 2 * Math.sqrt(Math.max(0, r(c.y1) ** 2 - mid ** 2))) : depth) /
      (inner ? 7.6 : 6.4) -
    1;
  const cut = text.length > room ? `${text.slice(0, Math.max(1, Math.floor(room) - 1))}…` : text;
  return { transform, text: cut, inner };
}

/** One harness's installed skills and the ones never called. */
export interface NeverCalled {
  harness: string;
  installed: number;
  /** Skills loaded in sessions and called in none, heaviest first. */
  skills: { item: string; tokens: number }[];
}

/**
  Per harness, its installed skills and those `isDead` marks, less any the usage counted a call of, so the rim
  never contradicts the rings. `tokens` is what each adds to the average session.
*/
export function neverCalled(
  sheets: readonly Sheet[],
  links: readonly SkillLink[],
): Map<string, NeverCalled> {
  const called = new Set(links.map((l) => `${l.h}\u0000${l.s}`));
  const out = new Map<string, NeverCalled>();
  for (const sheet of sheets) {
    const cost = costOn(sheet);
    const installed = sheet.lines.filter((l) => l.ref.kind === "skill" && l.scope);
    if (!installed.length) continue;
    const skills = installed
      .filter((l) => isDead(l) && !called.has(`${sheet.harness}\u0000${l.item}`))
      .map((l) => ({ item: l.item, tokens: cost(l) }))
      .sort((a, b) => b.tokens - a.tokens || (a.item < b.item ? -1 : +(a.item > b.item)));
    out.set(sheet.harness, { harness: sheet.harness, installed: installed.length, skills });
  }
  return out;
}
