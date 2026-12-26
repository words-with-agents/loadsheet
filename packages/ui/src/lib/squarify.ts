export interface Rect<T> {
  item: T;
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
  Squarified treemap (Bruls, Huizing, van Wijk): rows that keep each block close to square. Items go largest first
  unless `ordered` keeps the order given, so a caller can put some items last.
*/
export function squarify<T extends { value: number }>(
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
  let total = 0;
  for (const item of list) total += item.value;
  if (!total) return out;
  const scale = (w * h) / total;
  const n = list.length;
  const areas = new Float64Array(n);
  for (let i = 0; i < n; i++) areas[i] = list[i]!.value * scale;
  let start = 0;
  while (start < n) {
    const short = Math.min(w, h);
    const short2 = short * short;
    let rowSum = areas[start]!;
    let rowMin = rowSum;
    let rowMax = rowSum;
    const s2 = rowSum * rowSum;
    let curWorst = Math.max((short2 * rowMax) / s2, s2 / (short2 * rowMin));
    let end = start + 1;
    while (end < n) {
      const a = areas[end]!;
      const nextSum = rowSum + a;
      const nextMin = a < rowMin ? a : rowMin;
      const nextMax = a > rowMax ? a : rowMax;
      const nextS2 = nextSum * nextSum;
      const nextWorst = Math.max((short2 * nextMax) / nextS2, nextS2 / (short2 * nextMin));
      if (!(nextWorst <= curWorst)) break;
      rowSum = nextSum;
      rowMin = nextMin;
      rowMax = nextMax;
      curWorst = nextWorst;
      end++;
    }
    if (w >= h) {
      const cw = rowSum / h;
      let cy = y;
      for (let k = start; k < end; k++) {
        const ch = areas[k]! / cw;
        out.push({ item: list[k]!, x, y: cy, w: cw, h: ch });
        cy += ch;
      }
      x += cw;
      w -= cw;
    } else {
      const ch = rowSum / w;
      let cx = x;
      for (let k = start; k < end; k++) {
        const cw = areas[k]! / ch;
        out.push({ item: list[k]!, x: cx, y, w: cw, h: ch });
        cx += cw;
      }
      y += ch;
      h -= ch;
    }
    start = end;
  }
  return out;
}
