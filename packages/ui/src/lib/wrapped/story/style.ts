/* ---------- palette (loadsheet kind tokens, light + bright) ---------- */
export const P: Record<string, string> = {
  ink: "#1c1c1a",
  paper: "#f6f5f0",
  mcp: "#c2410c",
  mcp2: "#f08a4b",
  instr: "#15803d",
  instr2: "#3fbf78",
  skill: "#2563eb",
  skill2: "#6ba6f7",
  agent: "#0e7490",
  agent2: "#2fc1dd",
  pskill: "#4338ca",
  pskill2: "#a5b4fc",
  dead: "#b91c1c",
  dead2: "#f87171",
  deadbg: "#f6dcd5",
  h: "#8f8f88",
  h2: "#c4c4be",
  dim: "#3a3a37",
};

export const col = (c: string) => P[c] || c;

// The prototype's stylesheet, every rule under #story so the page's own base styles never reach the story.
export const CSS = `
#story{--ink:${P.ink};--paper:${P.paper};--u:1px;--fg:var(--ink);--sans:"Geist",ui-sans-serif,system-ui,sans-serif;--mono:"Geist Mono",ui-monospace,monospace;--pixel:"Geist Pixel Square","Geist Mono",monospace;--focus:${P.skill2}}
#story,#story *{box-sizing:border-box}
#story{position:fixed;inset:0;z-index:40;overflow:hidden;background:var(--paper);color:var(--ink);font:400 16px/normal var(--sans);letter-spacing:normal;font-synthesis:initial;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;cursor:pointer;user-select:none;-webkit-user-select:none;touch-action:none;-webkit-tap-highlight-color:transparent}
#story #world,#story #ghost{position:absolute;inset:0}
#story #bg,#story #blocks,#story #parts,#story #text{position:absolute;inset:0}
#story #bg{z-index:0}#story #blocks{z-index:1;isolation:isolate}#story #parts{z-index:2;pointer-events:none}#story #text{z-index:3}
#story #bg>div{position:absolute;inset:0}
#story .blk{position:absolute;left:0;top:0;transform-origin:0 0;will-change:transform}
#story #blocks,#story #parts,#story #text,#story .blk{contain:layout style}
#story .fills,#story .accs{position:absolute;inset:0}
#story .fill{position:absolute;inset:0;transform-origin:0 50%}
#story .acc{position:absolute;transform-origin:50% 50%;will-change:transform}
#story .shape{position:absolute;inset:0}
#story .shape.circle{border-radius:50%}
#story .shape.ring{border-radius:50%;border-style:solid}
#story .pt{position:absolute;border-radius:50%;will-change:transform,opacity}
#story #text{pointer-events:none}
#story .t{position:absolute;white-space:pre;margin:0}
#story .t.num{font-family:var(--pixel);font-weight:400;font-size:calc(var(--u)*260);line-height:.8;font-variant-numeric:tabular-nums;letter-spacing:-.01em}
#story .t.h{font-weight:700;font-size:calc(var(--u)*104);line-height:.9;letter-spacing:-.05em;text-wrap-style:balance}
#story .t.p{font-weight:500;font-size:calc(var(--u)*27);line-height:1.22;letter-spacing:-.015em;white-space:normal;text-wrap:balance}
#story .t.p.long{text-wrap:pretty}
#story .t.p.list>span{display:block}
#story .t.p.list>span+span{margin-top:.28em}
#story .t.p.list>span.tot{margin-top:calc(var(--u)*22);text-wrap:pretty}
#story .t.m{font-family:var(--mono);font-weight:500;font-size:calc(var(--u)*14);line-height:1.3;font-variant-numeric:tabular-nums}
#story .t.m b{font-weight:500;opacity:.66;margin-left:.6em}
#story .t.m.stack b{display:block;margin-left:0}
#story .t.m.wrap{white-space:normal;text-wrap:balance}
#story .t.m.wrap .nm{white-space:normal}
#story .t.m.ctr{text-align:center}
#story .t.m.pile span{display:flex;gap:.6em;line-height:1.45}
#story .t.m.pile span.hd{opacity:.6}
#story .t.m.pile i{font-style:normal;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#story .t.m.pile b{margin-left:0}
#story .t.m.chip{display:block;white-space:pre;color:inherit;font-family:var(--mono);font-weight:500;line-height:1.3;background:var(--chip);padding:calc(var(--u)*1) calc(var(--u)*5);border-radius:calc(var(--u)*3)}
#story .t.rule{background:currentColor}
#story .t.btn{pointer-events:auto;font-weight:600;font-size:calc(var(--u)*22);line-height:normal;letter-spacing:-.01em;padding:calc(var(--u)*17) calc(var(--u)*28);border-radius:calc(var(--u)*8);border:calc(var(--u)*2) solid currentColor;cursor:pointer;background:transparent;color:inherit;font-family:inherit}
#story .t.btn.solid{background:currentColor}
#story .t.btn.solid span{color:var(--btn-on)}
#story .t.btn:active{transform:scale(.96)}
#story .t.btn:focus-visible{outline:calc(var(--u)*3) solid var(--focus);outline-offset:calc(var(--u)*3)}
#story #chrome{position:absolute;inset:0;pointer-events:none;color:var(--fg);z-index:50}
#story #prog{position:absolute;left:calc(var(--u)*24);right:calc(var(--u)*24);top:calc(var(--u)*18);display:flex;gap:calc(var(--u)*6)}
#story .seg{flex:1;height:calc(var(--u)*4);border-radius:calc(var(--u)*2);background:color-mix(in srgb,currentColor 24%,transparent);overflow:hidden}
#story .seg>div{display:block;height:100%;background:currentColor;transform-origin:0 50%;transform:scaleX(0)}
#story #mark{position:absolute;left:calc(var(--u)*20);bottom:calc(var(--u)*18);display:flex;align-items:center;gap:calc(var(--u)*8);font-family:var(--pixel);font-size:calc(var(--u)*17);line-height:1;color:var(--ink);padding:calc(var(--u)*7) calc(var(--u)*12) calc(var(--u)*7) calc(var(--u)*8);isolation:isolate;transform-origin:0 0}
#story #markBg{position:absolute;inset:0;z-index:-1;background:var(--paper);border-radius:calc(var(--u)*7);box-shadow:0 0 0 calc(var(--u)*1) rgb(28 28 26/.16),0 calc(var(--u)*2) calc(var(--u)*8) rgb(28 28 26/.14)}
#story #markBy{pointer-events:auto;color:inherit;opacity:.55;text-decoration:none;margin-left:calc(var(--u)*2)}#story #markBy:hover{opacity:1;text-decoration:underline}#story #markBy:focus-visible{opacity:1;outline:calc(var(--u)*2) solid var(--focus);outline-offset:calc(var(--u)*2);border-radius:calc(var(--u)*2)}
#story #mark svg{width:calc(var(--u)*20);height:calc(var(--u)*20)}
#story #toast{position:absolute;left:50%;bottom:calc(var(--u)*24);transform:translateX(-50%);font-family:var(--mono);font-size:calc(var(--u)*14);padding:calc(var(--u)*9) calc(var(--u)*14);border-radius:calc(var(--u)*6);background:var(--paper);color:var(--ink);opacity:0;pointer-events:none}
#share{font-size:16px;line-height:normal;letter-spacing:normal;cursor:default;user-select:text;-webkit-user-select:text}
#story .lg{display:inline-block;width:1.2em;height:1.2em;vertical-align:-.27em;margin-right:.42em}
#story .lg svg{display:block;width:100%;height:100%}
#story .t.vc{transform:translateY(-50%)}
#story .t.m.wrap{white-space:normal}
#story .t.m.ax{font-size:calc(var(--u)*12);letter-spacing:.02em}
#story .shape.logo svg{display:block;width:100%;height:100%}
#story .nm{white-space:nowrap}
#story .shape.fav{border-radius:22%;background-color:var(--paper);background-repeat:no-repeat;background-position:50% 50%;background-size:68% 68%}
#story #hits{position:absolute;inset:0;z-index:4;pointer-events:none}
#story .hit{position:absolute;pointer-events:auto;outline:none;border-radius:calc(var(--u)*4)}
#story .hit::after{content:'';position:absolute;left:calc(var(--u)*-3);right:calc(var(--u)*-3);top:var(--bt,calc(var(--u)*-3));bottom:calc(var(--u)*-3);border-radius:calc(var(--u)*5);pointer-events:none}
#story .hit:focus-visible::after{box-shadow:0 0 0 calc(var(--u)*2) var(--focus)}
#story #pop{position:absolute;left:0;top:0;min-width:calc(var(--u)*220);padding:max(8px,calc(var(--u)*12)) max(10px,calc(var(--u)*14));border-radius:max(6px,calc(var(--u)*8));background:var(--paper);color:var(--ink);font-family:var(--mono);font-size:max(12px,calc(var(--u)*13));line-height:1.25;max-width:calc(100% - 24px);font-variant-numeric:tabular-nums;box-shadow:0 0 0 calc(var(--u)*1) rgb(28 28 26/.16),0 calc(var(--u)*6) calc(var(--u)*24) rgb(0 0 0/.28);opacity:0;pointer-events:none;white-space:nowrap}
#story #pop .pd{font-family:var(--sans);font-weight:600;font-size:max(13px,calc(var(--u)*15));white-space:normal;overflow-wrap:anywhere;letter-spacing:-.01em;margin-bottom:calc(var(--u)*8)}
#story #pop .prow{display:flex;justify-content:space-between;gap:max(14px,calc(var(--u)*18))}
#story #pop .prow+.prow{margin-top:calc(var(--u)*3)}
#story #pop .prow span:first-child{opacity:.62}
#story #pop .prow.mix span:first-child{opacity:1}
#story #pop .ps{height:calc(var(--u)*1);background:currentColor;opacity:.14;margin:calc(var(--u)*8) 0}
#story .cells{position:absolute;inset:0;z-index:0;pointer-events:none}
#story .cells svg{position:absolute;left:0;top:0;width:100%;height:100%;overflow:visible}
#story .cc .rim circle{fill:#d6d5cd;transition:fill .6s}
#story .cc .mem circle{fill:#e9e8e1;transition:fill .6s}
#story .cc.flood .rim circle,#story .cc.flood .mem circle{fill:${P.mcp2}}
#story .cc .shape{stroke:transparent;stroke-width:2;transition:stroke .15s}
#story .cc .cell.hl .shape{stroke:var(--ink)}
#story .cc .chip{fill:var(--paper)}
#story .cc .label{font:500 14px var(--mono);font-variant-numeric:tabular-nums;transition:opacity .2s}
#story .cc .label .s{opacity:.66}
#story .t.mid{transform:translate(-50%,-50%);text-align:center}
#story .hit.round,#story .hit.round::after{border-radius:50%}
#story .hit.dot{border-radius:0}
#story .hit.dot::after{inset:var(--di);border-radius:50%}
#story .hit.dot.on:not(:focus-visible)::after{box-shadow:0 0 0 calc(var(--u)*1.5) var(--ink)}
`;

export const MARK_SVG = `<svg viewBox="0 0 32 32" aria-hidden="true"><path d="M7 3h10v26H7a4 4 0 0 1-4-4V7a4 4 0 0 1 4-4Z" fill="currentColor"/><path d="M19 3h6a4 4 0 0 1 4 4v7H19Z" fill="${P.mcp}"/><rect x="19" y="16" width="4.5" height="13" fill="${P.instr}"/><path d="M25.5 16H29v9a4 4 0 0 1-3.5 4Z" fill="${P.skill}"/></svg>`;

/* ---------- easing ---------- */
export const cssEasing = new WeakMap<(t: number) => number, string>();

export function bezier(x1: number, y1: number, x2: number, y2: number) {
  const cx = 3 * x1,
    bx = 3 * (x2 - x1) - cx,
    ax = 1 - cx - bx;
  const cy = 3 * y1,
    by = 3 * (y2 - y1) - cy,
    ay = 1 - cy - by;
  const X = (t: number) => ((ax * t + bx) * t + cx) * t,
    Y = (t: number) => ((ay * t + by) * t + cy) * t;
  const dX = (t: number) => (3 * ax * t + 2 * bx) * t + cx;
  const solve = (x: number) => {
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    let t = x;
    for (let i = 0; i < 8; i++) {
      const d = X(t) - x;
      if (Math.abs(d) < 1e-6) return Y(t);
      const s = dX(t);
      if (Math.abs(s) < 1e-6) break;
      t -= d / s;
    }
    let lo = 0,
      hi = 1;
    t = x;
    while (hi - lo > 1e-6) {
      if (X(t) < x) lo = t;
      else hi = t;
      t = (lo + hi) / 2;
    }
    return Y(t);
  };
  let lut: Float64Array | null = null;
  const ease = (x: number) => {
    const idx = x * SAMPLES;
    const ri = Math.round(idx);
    if (ri >= 0 && ri <= SAMPLES && Math.abs(idx - ri) < 1e-12) {
      if (!lut) {
        lut = new Float64Array(SAMPLES + 1);
        for (let k = 0; k <= SAMPLES; k++) lut[k] = solve(k / SAMPLES);
      }
      return lut[ri]!;
    }
    return solve(x);
  };
  cssEasing.set(ease, `cubic-bezier(${x1},${y1},${x2},${y2})`);
  return ease;
}

export const EZ = bezier(0.7, 0, 0.2, 1);

// the move
export const EZ_RE = bezier(0.2, 0.62, 0.25, 1);

// retarget: leaves with velocity, no dead stop
export const EZ_EXIT = bezier(0.3, 0, 0.1, 1);

// a leaving block gets out of the way early
export const EZ_FLOOD = bezier(0.45, 0, 0.2, 1);

// the flood starts growing sooner, so the stage never empties
export const EZ_RISE = bezier(0.5, 0, 0.12, 1);

// a column climbing from the floor: slow start, long glide
// projects <-> models, in one move: the top project's cell stretches into the top bar (across in EZ_X, its row in EZ_Y)
export const EZ_X = bezier(0.65, 0, 0.35, 1),
  EZ_Y = bezier(0.2, 0.8, 0.2, 1),
  PAIR = 850;

export const CSS_EZ = "cubic-bezier(.7,0,.2,1)";

export const T_IN = "cubic-bezier(.16,1,.3,1)",
  T_OUT = "cubic-bezier(.7,0,.84,0)";

export const T_SET = "cubic-bezier(.2,.75,.2,1)";

// text and accents arriving during a move: the move's own decelerating tail
export const DUR = 700,
  STAG = 30,
  SAMPLES = 32,
  EXIT_DUR = 360;
