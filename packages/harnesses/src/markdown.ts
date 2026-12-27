// Minimal CommonMark scanner for instruction files and skills: strips fenced/indented code blocks
// and inline code spans while keeping other source verbatim, and extracts inline/reference link and
// image destinations without pulling in micromark/mdast.

const isAsciiPunct = (code: number): boolean =>
  (code >= 33 && code <= 47) ||
  (code >= 58 && code <= 64) ||
  (code >= 91 && code <= 96) ||
  (code >= 123 && code <= 126);

const isWhitespace = (code: number): boolean =>
  code === 32 || code === 9 || code === 10 || code === 13;

const isPlainStart = (ch: number): boolean =>
  (ch >= 65 && ch <= 90) ||
  (ch >= 97 && ch <= 122) ||
  ch === 91 ||
  ch === 34 ||
  ch === 39 ||
  ch === 40 ||
  ch === 46;

const normalizeLabel = (raw: string): string =>
  raw
    .trim()
    .replace(/[ \t\r\n]+/gu, " ")
    .toLowerCase()
    .toUpperCase();

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
};

const unescapeMarkdown = (raw: string): string => {
  if (!raw.includes("\\") && !raw.includes("&")) return raw;
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    if (ch === 92 && i + 1 < raw.length && isAsciiPunct(raw.charCodeAt(i + 1))) {
      out += raw[i + 1];
      i += 1;
      continue;
    }
    if (ch === 38) {
      const m = /^&(?:#(\d{1,7})|#[xX]([\da-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]*));/u.exec(
        raw.slice(i, i + 32),
      );
      if (m) {
        if (m[1]) {
          const cp = Number.parseInt(m[1], 10);
          out += cp === 0 || cp > 0x10ffff ? "\ufffd" : String.fromCodePoint(cp);
          i += m[0].length - 1;
          continue;
        }
        if (m[2]) {
          const cp = Number.parseInt(m[2], 16);
          out += cp === 0 || cp > 0x10ffff ? "\ufffd" : String.fromCodePoint(cp);
          i += m[0].length - 1;
          continue;
        }
        if (m[3] && m[3] in NAMED_ENTITIES) {
          out += NAMED_ENTITIES[m[3]];
          i += m[0].length - 1;
          continue;
        }
      }
    }
    out += raw[i];
  }
  return out;
};

let indentSpaces = 0;
let indentPos = 0;
let indentCol = 0;

/** Advance cursor past spaces/tabs, storing indentation columns and next index/column in module vars. */
const measureIndent = (line: string, pos: number, col: number, pending: number): void => {
  let p = pos;
  let c = col;
  let spaces = pending;
  while (p < line.length) {
    const ch = line.charCodeAt(p);
    if (ch === 32) {
      spaces += 1;
      c += 1;
      p += 1;
    } else if (ch === 9) {
      const step = 4 - (c % 4);
      spaces += step;
      c += step;
      p += 1;
    } else {
      break;
    }
  }
  indentSpaces = spaces;
  indentPos = p;
  indentCol = c;
};

let consumedPos = 0;
let consumedCol = 0;
let consumedPending = 0;

/** Advance cursor by `count` columns of spaces/tabs, storing next index/column/pending in module vars. */
const consumeColumns = (
  line: string,
  pos: number,
  col: number,
  pending: number,
  count: number,
): void => {
  let need = count;
  let p = pos;
  let c = col;
  let pend = pending;
  if (pend > 0) {
    const take = Math.min(pend, need);
    pend -= take;
    need -= take;
  }
  while (need > 0 && p < line.length) {
    const ch = line.charCodeAt(p);
    if (ch === 32) {
      p += 1;
      c += 1;
      need -= 1;
    } else if (ch === 9) {
      const step = 4 - (c % 4);
      p += 1;
      c += step;
      if (step <= need) {
        need -= step;
      } else {
        pend = step - need;
        need = 0;
      }
    } else {
      break;
    }
  }
  consumedPos = p;
  consumedCol = c;
  consumedPending = pend;
};

// A block quote marker consumes the `>` and at most one column of following whitespace.
const consumeQuoteMarker = (line: string, pos: number, col: number): void =>
  consumeColumns(line, pos + 1, col + 1, 0, 1);

const isThematicBreak = (line: string, pos: number): boolean => {
  const ch = line.charCodeAt(pos);
  if (ch !== 45 && ch !== 95 && ch !== 42) return false;
  let count = 0;
  for (let i = pos; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c === ch) count += 1;
    else if (c !== 32 && c !== 9) return false;
  }
  return count >= 3;
};

interface Fence {
  char: number;
  length: number;
  depth: number;
}

const matchOpeningFence = (line: string, pos: number): { char: number; length: number } | null => {
  const ch = line.charCodeAt(pos);
  if (ch !== 96 && ch !== 126) return null;
  let end = pos;
  while (end < line.length && line.charCodeAt(end) === ch) end += 1;
  const length = end - pos;
  if (length < 3) return null;
  // CommonMark §4.5: a backtick fence's info string cannot contain backticks.
  if (ch === 96) {
    for (let i = end; i < line.length; i++) {
      if (line.charCodeAt(i) === 96) return null;
    }
  }
  return { char: ch, length };
};

const isClosingFence = (line: string, pos: number, fence: Fence): boolean => {
  if (line.charCodeAt(pos) !== fence.char) return false;
  let end = pos;
  while (end < line.length && line.charCodeAt(end) === fence.char) end += 1;
  if (end - pos < fence.length) return false;
  for (let i = end; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c !== 32 && c !== 9) return false;
  }
  return true;
};

const matchListMarker = (line: string, pos: number, col: number, inParagraph: boolean) => {
  const ch = line.charCodeAt(pos);
  let markerEnd = -1;
  let isOne = false;
  if (ch === 45 || ch === 42 || ch === 43) {
    markerEnd = pos + 1;
    isOne = true;
  } else if (ch >= 48 && ch <= 57) {
    let i = pos;
    while (i < line.length && i - pos < 9 && line.charCodeAt(i) >= 48 && line.charCodeAt(i) <= 57) {
      i += 1;
    }
    if (i < line.length && (line.charCodeAt(i) === 46 || line.charCodeAt(i) === 41)) {
      isOne = i === pos + 1 && ch === 49;
      markerEnd = i + 1;
    }
  }
  if (markerEnd === -1) return null;
  if (markerEnd < line.length) {
    const next = line.charCodeAt(markerEnd);
    if (next !== 32 && next !== 9) return null;
  }
  const afterCol = col + (markerEnd - pos);
  measureIndent(line, markerEnd, afterCol, 0);
  const restBlank = indentPos >= line.length;
  // CommonMark §5.2: an empty item or an ordered list not starting at 1 cannot interrupt a paragraph.
  if (inParagraph && (restBlank || !isOne)) return null;
  return {
    markerEnd,
    afterCol,
    wsSpaces: indentSpaces,
    wsPos: indentPos,
    wsCol: indentCol,
    restBlank,
  };
};

const parseDestination = (text: string, start: number): { url: string; end: number } | null => {
  if (start >= text.length) return null;
  if (text.charCodeAt(start) === 60) {
    let i = start + 1;
    while (i < text.length) {
      const ch = text.charCodeAt(i);
      if (ch === 92 && i + 1 < text.length && isAsciiPunct(text.charCodeAt(i + 1))) {
        i += 2;
        continue;
      }
      if (ch === 62) return { url: unescapeMarkdown(text.slice(start + 1, i)), end: i + 1 };
      if (ch === 60 || ch === 10 || ch === 13) return null;
      i += 1;
    }
    return null;
  }
  let i = start;
  let parens = 0;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch <= 32 || ch === 127) break;
    if (ch === 92 && i + 1 < text.length && isAsciiPunct(text.charCodeAt(i + 1))) {
      i += 2;
      continue;
    }
    if (ch === 40) {
      parens += 1;
      if (parens > 32) return null;
    } else if (ch === 41) {
      if (parens === 0) break;
      parens -= 1;
    }
    i += 1;
  }
  if (parens !== 0 || i === start) return null;
  return { url: unescapeMarkdown(text.slice(start, i)), end: i };
};

const parseTitle = (text: string, start: number): { end: number } | null => {
  if (start >= text.length) return null;
  const open = text.charCodeAt(start);
  const close = open === 34 ? 34 : open === 39 ? 39 : open === 40 ? 41 : 0;
  if (!close) return null;
  let i = start + 1;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 92 && i + 1 < text.length && isAsciiPunct(text.charCodeAt(i + 1))) {
      i += 2;
      continue;
    }
    if (ch === close) return { end: i + 1 };
    if (open === 40 && ch === 40) return null;
    if (ch === 10 && i + 1 < text.length && text.charCodeAt(i + 1) === 10) return null;
    i += 1;
  }
  return null;
};

const tryParseDefinition = (
  text: string,
  start: number,
): { id: string; url: string; end: number } | null => {
  if (text.charCodeAt(start) !== 91) return null;
  let i = start + 1;
  let hasNonWs = false;
  while (i < text.length && i <= start + 1000) {
    const ch = text.charCodeAt(i);
    if (ch === 92 && i + 1 < text.length && isAsciiPunct(text.charCodeAt(i + 1))) {
      hasNonWs = true;
      i += 2;
      continue;
    }
    if (ch === 91) return null;
    if (ch === 93) break;
    if (!isWhitespace(ch)) hasNonWs = true;
    i += 1;
  }
  if (!hasNonWs || i >= text.length || text.charCodeAt(i) !== 93) return null;
  if (text.charCodeAt(i + 1) !== 58) return null;
  const label = text.slice(start + 1, i);
  i += 2;
  let newlines = 0;
  while (i < text.length) {
    const ch = text.charCodeAt(i);
    if (ch === 32 || ch === 9) i += 1;
    else if (ch === 10 && newlines === 0) {
      newlines = 1;
      i += 1;
    } else break;
  }
  const dest = parseDestination(text, i);
  if (!dest) return null;
  const afterDest = dest.end;

  let wsEnd = afterDest;
  let sawSpace = false;
  let sawNewline = false;
  while (wsEnd < text.length) {
    const ch = text.charCodeAt(wsEnd);
    if (ch === 32 || ch === 9) {
      sawSpace = true;
      wsEnd += 1;
    } else if (ch === 10 && !sawNewline) {
      sawSpace = true;
      sawNewline = true;
      wsEnd += 1;
    } else break;
  }

  let destLineEnd = afterDest;
  while (
    destLineEnd < text.length &&
    (text.charCodeAt(destLineEnd) === 32 || text.charCodeAt(destLineEnd) === 9)
  )
    destLineEnd += 1;
  const destEndsLine = destLineEnd === text.length || text.charCodeAt(destLineEnd) === 10;

  if (sawSpace && wsEnd < text.length) {
    const title = parseTitle(text, wsEnd);
    if (title) {
      let tail = title.end;
      while (tail < text.length && (text.charCodeAt(tail) === 32 || text.charCodeAt(tail) === 9))
        tail += 1;
      if (tail === text.length || text.charCodeAt(tail) === 10) {
        return {
          id: normalizeLabel(label),
          url: dest.url,
          end: tail < text.length ? tail + 1 : tail,
        };
      }
    }
  }
  if (destEndsLine) {
    return {
      id: normalizeLabel(label),
      url: dest.url,
      end: destLineEnd < text.length ? destLineEnd + 1 : destLineEnd,
    };
  }
  return null;
};

const buildTickIndex = (text: string, from: number): Map<number, number[]> => {
  const byLen = new Map<number, number[]>();
  let i = from;
  while (i < text.length) {
    const found = text.indexOf("`", i);
    if (found === -1) break;
    let end = found;
    while (end < text.length && text.charCodeAt(end) === 96) end += 1;
    const len = end - found;
    let list = byLen.get(len);
    if (!list) {
      list = [];
      byLen.set(len, list);
    }
    list.push(found);
    i = end;
  }
  return byLen;
};

const findInTickIndex = (byLen: Map<number, number[]>, ticks: number, openEnd: number): number => {
  const list = byLen.get(ticks);
  if (!list || list[list.length - 1]! < openEnd) return -1;
  let lo = 0;
  let hi = list.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid]! < openEnd) lo = mid + 1;
    else hi = mid;
  }
  return list[lo]! + ticks;
};

/** Returns exclusive end index of a matching N-backtick inline code span, or -1 if unmatched. */
const matchCodeSpan = (text: string, pos: number): number => {
  let openEnd = pos;
  while (openEnd < text.length && text.charCodeAt(openEnd) === 96) openEnd += 1;
  const ticks = openEnd - pos;
  let i = openEnd;
  while (i < text.length) {
    const found = text.indexOf("`", i);
    if (found === -1) return -1;
    let closeEnd = found;
    while (closeEnd < text.length && text.charCodeAt(closeEnd) === 96) closeEnd += 1;
    if (closeEnd - found === ticks) return closeEnd;
    i = closeEnd;
  }
  return -1;
};

interface Segment {
  start: number;
  end: number;
}

interface CodeRange {
  start: number;
  end: number;
  replacement: string;
}

interface BracketOpener {
  textStart: number;
  image: boolean;
  active: boolean;
}

const INLINE_WITH_LINKS = /[\\`<![\]]/g;
const INLINE_CODE_ONLY = /[\\`<]/g;

const scanInlineBlock = (
  segments: readonly Segment[],
  source: string,
  definitions: ReadonlyMap<string, string>,
  codeRanges: CodeRange[],
  destinations: Set<string> | null,
  markers: { tick: number; bracket: number },
): void => {
  const blockStart = segments[0]!.start;
  const blockEnd = segments[segments.length - 1]!.end;
  if (blockStart === blockEnd) return;

  // Blocks are ordered. Reuse a distant marker until we pass it.
  if (markers.tick !== -1 && markers.tick < blockStart)
    markers.tick = source.indexOf("`", blockStart);
  if (markers.bracket !== -1 && markers.bracket < blockStart)
    markers.bracket = source.indexOf("[", blockStart);
  let hasTick = markers.tick !== -1 && markers.tick < blockEnd;
  let hasBracket = markers.bracket !== -1 && markers.bracket < blockEnd;
  if (!hasTick && !hasBracket) return;

  const text =
    segments.length === 1
      ? source.slice(blockStart, blockEnd)
      : segments.map((s) => source.slice(s.start, s.end)).join("\n");
  if (!text) return;

  if (segments.length > 1) {
    if (hasTick) hasTick = text.includes("`");
    if (hasBracket) hasBracket = text.includes("[");
  }
  const activeDestinations = hasBracket ? destinations : null;
  if (!hasTick && activeDestinations === null) return;

  let segIdx = 0;
  let segCur = 0;
  const addCodeRange = (a: number, b: number) => {
    if (segments.length === 1) {
      const base = segments[0]!.start;
      codeRanges.push({ start: base + a, end: base + b, replacement: " " });
      return;
    }
    while (segIdx < segments.length) {
      const seg = segments[segIdx]!;
      const segEnd = segCur + (seg.end - seg.start);
      if (segEnd > a) break;
      segCur = segEnd + 1;
      segIdx += 1;
    }
    let idx = segIdx;
    let cur = segCur;
    let first = true;
    while (idx < segments.length) {
      const seg = segments[idx]!;
      const segStart = cur;
      const segEnd = cur + (seg.end - seg.start);
      if (segStart >= b) break;
      if (b > segStart && a < segEnd) {
        codeRanges.push({
          start: seg.start + Math.max(a, segStart) - segStart,
          end: seg.start + Math.min(b, segEnd) - segStart,
          replacement: first ? " " : "",
        });
        first = false;
      }
      cur = segEnd + 1;
      idx += 1;
    }
  };

  let tickIndex: Map<number, number[]> | null = null;
  const matchTick = (pos: number): number => {
    if (tickIndex !== null) {
      let openEnd = pos;
      while (openEnd < text.length && text.charCodeAt(openEnd) === 96) openEnd += 1;
      return findInTickIndex(tickIndex, openEnd - pos, openEnd);
    }
    const end = matchCodeSpan(text, pos);
    if (end === -1) {
      let openEnd = pos;
      while (openEnd < text.length && text.charCodeAt(openEnd) === 96) openEnd += 1;
      tickIndex = buildTickIndex(text, openEnd);
    }
    return end;
  };

  // Fast path: plain prose with inline code spans only (no links, HTML or backslash escapes).
  if (activeDestinations === null && !text.includes("<") && !text.includes("\\")) {
    let i = 0;
    while (i < text.length) {
      const tick = text.indexOf("`", i);
      if (tick === -1) break;
      const end = matchTick(tick);
      if (end !== -1) {
        addCodeRange(tick, end);
        i = end;
      } else {
        i = tick + 1;
        while (i < text.length && text.charCodeAt(i) === 96) i += 1;
      }
    }
    return;
  }

  const stack: BracketOpener[] = [];
  let activeLinks = 0;
  let noHtmlCommentClose = false;
  const special = activeDestinations !== null ? INLINE_WITH_LINKS : INLINE_CODE_ONLY;
  let i = 0;
  while (i < text.length) {
    special.lastIndex = i;
    const next = special.exec(text);
    if (!next) break;
    i = next.index;
    const ch = text.charCodeAt(i);
    if (ch === 92 && i + 1 < text.length && isAsciiPunct(text.charCodeAt(i + 1))) {
      i += 2;
      continue;
    }
    if (ch === 96) {
      const end = matchTick(i);
      if (end !== -1) {
        addCodeRange(i, end);
        i = end;
        continue;
      }
      while (i < text.length && text.charCodeAt(i) === 96) i += 1;
      continue;
    }
    if (ch === 60) {
      if (!noHtmlCommentClose && text.startsWith("<!--", i)) {
        const end = text.indexOf("-->", i + 4);
        if (end !== -1) {
          i = end + 3;
          continue;
        }
        noHtmlCommentClose = true;
      }
      const auto = /^<[a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^\s<>]*>/u.exec(text.slice(i, i + 256));
      if (auto) {
        i += auto[0].length;
        continue;
      }
      const tag =
        /^<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[a-zA-Z_:][a-zA-Z0-9_.:-]*(?:\s*=\s*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*\s*\/?>/u.exec(
          text.slice(i, i + 512),
        );
      if (tag) {
        i += tag[0].length;
        continue;
      }
    }
    if (!activeDestinations) {
      i += 1;
      continue;
    }
    if (ch === 33 && i + 1 < text.length && text.charCodeAt(i + 1) === 91) {
      stack.push({ textStart: i + 2, image: true, active: true });
      i += 2;
      continue;
    }
    if (ch === 91) {
      stack.push({ textStart: i + 1, image: false, active: true });
      activeLinks += 1;
      i += 1;
      continue;
    }
    if (ch === 93) {
      const opener = stack.pop();
      if (!opener) {
        i += 1;
        continue;
      }
      if (!opener.image && opener.active) activeLinks -= 1;
      if (!opener.active) {
        i += 1;
        continue;
      }
      const after = i + 1;
      let matched = false;
      let nextI = after;

      if (after < text.length && text.charCodeAt(after) === 40) {
        let p = after + 1;
        while (p < text.length && isWhitespace(text.charCodeAt(p))) p += 1;
        if (p < text.length && text.charCodeAt(p) === 41) {
          matched = true;
          nextI = p + 1;
        } else {
          const dest = parseDestination(text, p);
          if (dest) {
            let q = dest.end;
            let hadWs = false;
            while (q < text.length && isWhitespace(text.charCodeAt(q))) {
              hadWs = true;
              q += 1;
            }
            if (q < text.length && text.charCodeAt(q) === 41) {
              activeDestinations.add(dest.url);
              matched = true;
              nextI = q + 1;
            } else if (hadWs) {
              const title = parseTitle(text, q);
              if (title) {
                let r = title.end;
                while (r < text.length && isWhitespace(text.charCodeAt(r))) r += 1;
                if (r < text.length && text.charCodeAt(r) === 41) {
                  activeDestinations.add(dest.url);
                  matched = true;
                  nextI = r + 1;
                }
              }
            }
          }
        }
      }

      if (!matched && definitions.size > 0) {
        let suppressedShortcut = false;
        if (after < text.length && text.charCodeAt(after) === 91) {
          let p = after + 1;
          let validRef = true;
          while (p < text.length && p - after <= 1000) {
            const c = text.charCodeAt(p);
            if (c === 92 && p + 1 < text.length && isAsciiPunct(text.charCodeAt(p + 1))) {
              p += 2;
              continue;
            }
            if (c === 91) {
              validRef = false;
              break;
            }
            if (c === 93) break;
            p += 1;
          }
          if (validRef && p < text.length && text.charCodeAt(p) === 93) {
            const refRaw =
              p === after + 1 ? text.slice(opener.textStart, i) : text.slice(after + 1, p);
            const id = normalizeLabel(refRaw);
            const url = id ? definitions.get(id) : undefined;
            if (url !== undefined) {
              activeDestinations.add(url);
              matched = true;
              nextI = p + 1;
            } else {
              suppressedShortcut = true;
            }
          }
        }

        if (!matched && !suppressedShortcut) {
          const raw = text.slice(opener.textStart, i);
          let validShortcut = raw.length <= 999;
          for (let k = 0; validShortcut && k < raw.length; k++) {
            const c = raw.charCodeAt(k);
            if (c === 92 && k + 1 < raw.length && isAsciiPunct(raw.charCodeAt(k + 1))) {
              k += 1;
              continue;
            }
            if (c === 91 || c === 93) validShortcut = false;
          }
          if (validShortcut) {
            const id = normalizeLabel(raw);
            const url = id ? definitions.get(id) : undefined;
            if (url !== undefined) {
              activeDestinations.add(url);
              matched = true;
              nextI = after;
            }
          }
        }
      }

      if (matched && !opener.image && activeLinks > 0) {
        for (let s = stack.length - 1; s >= 0; s--) {
          const item = stack[s]!;
          if (!item.image) {
            if (!item.active) break;
            item.active = false;
            activeLinks -= 1;
            if (activeLinks === 0) break;
          }
        }
      }
      i = nextI;
      continue;
    }
    i += 1;
  }
};

type Container =
  | { kind: "quote" }
  | { kind: "list"; indent: number; startedBlank: boolean; seenContent: boolean };

// CommonMark §4.6. Block tags and standalone tags end at a blank line.
const blankLine = /^[ \t]*$/u;
const htmlBlockEnd = (line: string, inParagraph: boolean): RegExp | null => {
  if (/^<(?:script|pre|style|textarea)(?:[ \t>]|$)/iu.test(line))
    return /<\/(?:script|pre|style|textarea)>/iu;
  if (line.startsWith("<!--")) return /-->/u;
  if (line.startsWith("<?")) return /\?>/u;
  if (line.startsWith("<![CDATA[")) return /\]\]>/u;
  if (/^<![a-z]/iu.test(line)) return />/u;
  if (
    /^<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t>]|\/>|$)/iu.test(
      line,
    )
  )
    return blankLine;
  if (
    !inParagraph &&
    /^<(?:\/[a-z][\w-]*|[a-z][\w-]*(?:[ \t]+[a-z_:][\w.:-]*(?:[ \t]*=[ \t]*(?:"[^"]*"|'[^']*'|[^ \t"'=<>\x60]+))?)*[ \t]*\/?)>[ \t]*$/iu.test(
      line,
    )
  )
    return blankLine;
  return null;
};

/**
 * Strips CommonMark code blocks and inline code spans from `source` (keeping other text verbatim)
 * and, when `extractLinks` is true, collects every inline and resolved reference link/image URL.
 */
export const scanMarkdown = (
  source: string,
  extractLinks = true,
): { prose: string; destinations: Set<string> } => {
  const hasCR = source.includes("\r");
  const containers: Container[] = [];
  let fence: Fence | null = null;
  let html: { depth: number; end: RegExp } | null = null;
  let inParagraph = false;
  const codeRanges: CodeRange[] = [];
  const definitions = new Map<string, string>();
  const inlineBlocks: Segment[][] = [];
  let currentBlock: Segment[] = [];

  const flushBlock = () => {
    if (currentBlock.length === 0) return;
    if (extractLinks) {
      let joined: string | undefined;
      let cursor = 0;
      let index = 0;
      while (index < currentBlock.length) {
        const first = currentBlock[index]!;
        if (first.start === first.end) break;
        const firstCode = source.charCodeAt(first.start);
        if (firstCode !== 91 && firstCode !== 32 && firstCode !== 9) break;
        let wsPos = 0;
        if (firstCode !== 91) {
          const line = source.slice(first.start, first.end);
          measureIndent(line, 0, 0, 0);
          if (indentSpaces > 3 || line.charCodeAt(indentPos) !== 91) break;
          wsPos = indentPos;
        }
        joined ??= currentBlock.map((seg) => source.slice(seg.start, seg.end)).join("\n");
        const def = tryParseDefinition(joined, cursor + wsPos);
        if (!def) break;
        if (!definitions.has(def.id)) definitions.set(def.id, def.url);
        while (cursor < def.end) {
          const seg = currentBlock[index++]!;
          cursor += seg.end - seg.start + 1;
        }
      }
      if (index) currentBlock = currentBlock.slice(index);
    }
    if (currentBlock.length > 0) {
      inlineBlocks.push(currentBlock);
      currentBlock = [];
    }
  };

  let offset = 0;
  let done = false;
  while (!done) {
    const start = offset;
    let contentEnd: number;
    if (!hasCR) {
      const end = source.indexOf("\n", offset);
      if (end === -1) {
        contentEnd = source.length;
        done = true;
      } else {
        contentEnd = end;
        offset = end + 1;
      }
    } else {
      let end = offset;
      while (end < source.length) {
        const ch = source.charCodeAt(end);
        if (ch === 10 || ch === 13) break;
        end += 1;
      }
      contentEnd = end;
      if (end === source.length) {
        done = true;
      } else if (source.charCodeAt(end) === 13 && source.charCodeAt(end + 1) === 10) {
        offset = end + 2;
      } else {
        offset = end + 1;
      }
    }

    if (containers.length === 0 && fence === null && html === null) {
      if (start === contentEnd) {
        inParagraph = false;
        flushBlock();
        continue;
      }
      if (isPlainStart(source.charCodeAt(start))) {
        inParagraph = true;
        currentBlock.push({ start, end: contentEnd });
        continue;
      }
    }

    const line = source.slice(start, contentEnd);
    let pos = 0;
    let col = 0;
    let pending = 0;

    let matched = 0;
    for (; matched < containers.length; matched++) {
      const container = containers[matched]!;
      measureIndent(line, pos, col, pending);
      if (container.kind === "quote") {
        if (indentSpaces > 3 || line.charCodeAt(indentPos) !== 62) break;
        consumeQuoteMarker(line, indentPos, indentCol);
        pos = consumedPos;
        col = consumedCol;
        pending = consumedPending;
      } else if (indentPos >= line.length) {
        if (container.startedBlank && !container.seenContent) break;
        pos = indentPos;
        col = indentCol;
        pending = 0;
      } else if (indentSpaces >= container.indent) {
        consumeColumns(line, pos, col, pending, container.indent);
        pos = consumedPos;
        col = consumedCol;
        pending = consumedPending;
        container.seenContent = true;
      } else {
        break;
      }
    }

    if (fence !== null) {
      if (matched < fence.depth) {
        fence = null;
        containers.length = matched;
        inParagraph = false;
      } else {
        measureIndent(line, pos, col, pending);
        codeRanges.push({ start: start + pos, end: contentEnd, replacement: "" });
        if (indentSpaces <= 3 && isClosingFence(line, indentPos, fence)) {
          fence = null;
          inParagraph = false;
        }
        continue;
      }
    }

    if (html !== null) {
      if (matched < html.depth) {
        html = null;
        containers.length = matched;
      } else {
        if (html.end.test(line.slice(pos))) html = null;
        continue;
      }
    }

    measureIndent(line, pos, col, pending);
    if (indentPos >= line.length) {
      containers.length = matched;
      inParagraph = false;
      flushBlock();
      continue;
    }

    const canLazyContinue = inParagraph && matched < containers.length;
    if (!canLazyContinue && matched < containers.length) {
      containers.length = matched;
      flushBlock();
      inParagraph = false;
    }

    let openedContainer = false;
    for (;;) {
      measureIndent(line, pos, col, pending);
      if (indentSpaces > 3 || indentPos >= line.length) break;
      const wsPos = indentPos;
      const wsCol = indentCol;
      if (line.charCodeAt(wsPos) === 62) {
        if (matched < containers.length) containers.length = matched;
        flushBlock();
        inParagraph = false;
        openedContainer = true;
        consumeQuoteMarker(line, wsPos, wsCol);
        pos = consumedPos;
        col = consumedCol;
        pending = consumedPending;
        containers.push({ kind: "quote" });
        matched = containers.length;
        continue;
      }
      if (isThematicBreak(line, wsPos)) break;
      const list = matchListMarker(
        line,
        wsPos,
        wsCol,
        inParagraph && !openedContainer && containers[matched]?.kind !== "list",
      );
      if (list) {
        if (matched < containers.length) containers.length = matched;
        flushBlock();
        inParagraph = false;
        openedContainer = true;
        const containerStartCol = col - pending;
        if (list.restBlank) {
          const indent = list.afterCol + 1 - containerStartCol;
          containers.push({ kind: "list", indent, startedBlank: true, seenContent: false });
          pos = list.wsPos;
          col = list.wsCol;
          pending = 0;
        } else if (list.wsSpaces >= 5) {
          const indent = list.afterCol + 1 - containerStartCol;
          containers.push({ kind: "list", indent, startedBlank: false, seenContent: true });
          consumeColumns(line, list.markerEnd, list.afterCol, 0, 1);
          pos = consumedPos;
          col = consumedCol;
          pending = consumedPending;
        } else {
          const indent = list.afterCol + list.wsSpaces - containerStartCol;
          containers.push({ kind: "list", indent, startedBlank: false, seenContent: true });
          pos = list.wsPos;
          col = list.wsCol;
          pending = 0;
        }
        matched = containers.length;
        continue;
      }
      break;
    }

    measureIndent(line, pos, col, pending);
    const wsSpaces = indentSpaces;
    const wsPos = indentPos;
    if (wsPos >= line.length) {
      flushBlock();
      inParagraph = false;
      continue;
    }

    if (!inParagraph && wsSpaces >= 4) {
      flushBlock();
      codeRanges.push({ start: start + pos, end: contentEnd, replacement: "" });
      continue;
    }

    if (wsSpaces <= 3) {
      const open = matchOpeningFence(line, wsPos);
      if (open) {
        if (matched < containers.length) containers.length = matched;
        flushBlock();
        inParagraph = false;
        fence = { ...open, depth: containers.length };
        codeRanges.push({ start: start + pos, end: contentEnd, replacement: "" });
        continue;
      }

      const firstChar = line.charCodeAt(wsPos);
      const end = firstChar === 60 ? htmlBlockEnd(line.slice(wsPos), inParagraph) : null;
      if (end) {
        if (matched < containers.length) containers.length = matched;
        flushBlock();
        inParagraph = false;
        if (!end.test(line.slice(wsPos))) html = { depth: containers.length, end };
        continue;
      }

      if (firstChar === 35 && /^#{1,6}(?:[ \t]|$)/u.test(line.slice(wsPos))) {
        if (matched < containers.length) containers.length = matched;
        flushBlock();
        inParagraph = false;
        inlineBlocks.push([{ start: start + pos, end: contentEnd }]);
        continue;
      }

      if (
        inParagraph &&
        matched === containers.length &&
        (firstChar === 61 || firstChar === 45) &&
        /^(?:=+|-+)[ \t]*$/u.test(line.slice(wsPos))
      ) {
        flushBlock();
        inParagraph = false;
        continue;
      }

      if (isThematicBreak(line, wsPos)) {
        if (matched < containers.length) containers.length = matched;
        flushBlock();
        inParagraph = false;
        continue;
      }
    }

    inParagraph = true;
    currentBlock.push({ start: start + pos, end: contentEnd });
  }
  flushBlock();

  const destinations = extractLinks ? new Set<string>() : null;
  const markers = {
    tick: source.indexOf("`"),
    bracket: destinations === null ? -1 : source.indexOf("["),
  };
  if (markers.tick !== -1 || markers.bracket !== -1) {
    for (const block of inlineBlocks) {
      scanInlineBlock(block, source, definitions, codeRanges, destinations, markers);
    }
  }

  let prose = source;
  if (codeRanges.length > 0) {
    codeRanges.sort((a, b) => a.start - b.start);
    const kept: string[] = [];
    let cursor = 0;
    for (const r of codeRanges) {
      if (r.start < cursor) continue;
      kept.push(source.slice(cursor, r.start), r.replacement);
      cursor = r.end;
    }
    kept.push(source.slice(cursor));
    prose = kept.join("");
  }

  return { prose, destinations: destinations ?? new Set() };
};

/** Returns `source` with Markdown code blocks and inline code spans stripped. */
export const stripMarkdownCode = (source: string): string => scanMarkdown(source, false).prose;
