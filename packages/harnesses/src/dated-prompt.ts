import type { DatedPrompt } from "@loadsheet/schema";
import { stripMarkdownCode } from "./markdown.ts";

/**
 * Group 1 of the Claude Code prompt audit, from its "Signals" rows: 1a pressure language, 1b
 * reasoning scaffolds, 1d fossils. Only the rows a match in an instruction file settles: rows that
 * need the code around a request (`stop_sequences`, `temperature`), a context a regex cannot see
 * (image-reading prompts, a turn cadence, "attached to actual requirements") or a judgment the
 * audit leaves to a reader (hand-offs to "agents", who may be people, and bare `3.5`/`3.7`) are
 * left out. So is "think harder", a thinking keyword some agents act on, which the audit counts as
 * configuration in an agent's own files.
 */
// Pressure: case-sensitive caps + `!!` run on original text; the rest run on lowercased text.
const PRESSURE_EXACT = /\b(?:MUST|NEVER|ALWAYS|CRITICAL|IMPORTANT)\b|!!/g;
const PRESSURE_LOWER =
  /\b(?:you (?:tend to|often|sometimes)|(?:be|stay) (?:extra|very|especially) (?:careful|cautious)|demanding (?:editor|reader|reviewer))\b/g;
const PRESSURE_BE_TOO = /\bdon['’]?t be too \w+/g;

// Scaffolds: keep `step-by-step` separate from the other branches only when `"step"` appears, so
// overlapping text (`"think less step by step"`) counts identically while plain prose scans once.
const SCAFFOLDS_WITH_STEP =
  /\b(?:think|reason)(?:s|ing|ed)?\W+(?:\w+\W+){0,4}step[- ]by[- ]step|\btake a deep breath|\bwrite (?:out|down)(?: all of)? your (?:reasoning|thinking|working)|\bshow (?:all of )?your (?:reasoning|thinking|work|working)\b/g;
const SCAFFOLDS_OTHER =
  /\b(?:think less|do not think|every [0-9]+ (?:tool calls|messages)|at most [0-9]+ (?:words|sentences))\b|\bdon['’]?t overthink|<(?:scratchpad|thinking|brainstorm)>/g;
const SCAFFOLDS_NO_STEP =
  /\btake a deep breath|\bwrite (?:out|down)(?: all of)? your (?:reasoning|thinking|working)|\b(?:show (?:all of )?your (?:reasoning|thinking|work|working)|think less|do not think|every [0-9]+ (?:tool calls|messages)|at most [0-9]+ (?:words|sentences))\b|\bdon['’]?t overthink|<(?:scratchpad|thinking|brainstorm)>/g;

// Fossils: non-overlapping patterns combined into one pass; the two slow/potentially-overlapping
// patterns (`no bullets/headers` and `subagent/delegat`) are guarded by cheap substring checks.
const FOSSILS_COMMON =
  /\bclaude-(?:2|3|instant)|\bclaude-(?:opus|sonnet)-4(?:-(?:0|1|2025)|@)|\b(?:hold (?:all )?(?:findings|results)|don['’]?t narrate|no interim|internal (?:xml )?tags|before (?:each|a) tool call|never use (?:bullets|headers|bold)|fan(?:s|ning)? out|verify (?:twice|again|your work)|(?:time|context) is (?:limited|short)|tokens are limited)\b|\b(?:orchestrator|lead|coordinator) (?:never|must not|does not|doesn['’]t) (?:write|edit|code|implement)|\bdouble-?check|\bre-?verify|\byou (?:only )?have (?:only |about |around )?[0-9][0-9,.]*k? (?:more )?(?:seconds?|minutes?|hours?|tokens)|\brun(?:ning)? (?:out of|low on) (?:time|context|tokens)|\b(?:have limited|short on) (?:time|context|tokens)|\$[0-9][0-9,.]* (?:budget|limit)|\b(?:budget|limit) (?:is|of) \$[0-9][0-9,.]*/g;
const FOSSILS_NO_FORMAT_TAIL =
  /\bno (?:bullets?(?: points?)?|headers?)\b(?=[ \t]*(?:[.!?;,:]|$)|[ \t]+(?:in|or|and)\b)/gm;
const FOSSILS_DELEGATE =
  /\b(?:by default|always|every|goes to)\W+(?:\w+\W+){0,3}(?:sub-?agents?|delegat)/g;

const isLineTerminator = (ch: number) => ch === 10 || ch === 13 || ch === 0x2028 || ch === 0x2029;
const isSentenceEnd = (ch: number) => ch === 46 || ch === 33 || ch === 63 || ch === 59;

/** Matches `(?:^|[.!?;][ \t])[ \t]*(?:(?:[-+*>]|\d+[.)])[ \t]+)*` before each tail hit in linear time. */
const countNoFormat = (input: string): number => {
  let count = 0;
  let lastEnd = 0;
  FOSSILS_NO_FORMAT_TAIL.lastIndex = 0;
  for (
    let match = FOSSILS_NO_FORMAT_TAIL.exec(input);
    match;
    match = FOSSILS_NO_FORMAT_TAIL.exec(input)
  ) {
    let i = match.index;
    let matched = false;
    for (;;) {
      let j = i;
      while (j > lastEnd && (input.charCodeAt(j - 1) === 32 || input.charCodeAt(j - 1) === 9)) {
        j -= 1;
      }
      if (j === 0 || isLineTerminator(input.charCodeAt(j - 1))) {
        matched = true;
        break;
      }
      if (j > lastEnd && j < i && isSentenceEnd(input.charCodeAt(j - 1))) {
        matched = true;
        break;
      }
      if (j === i || j === lastEnd) break;
      const prev = j - 1;
      const ch = input.charCodeAt(prev);
      if (ch === 45 || ch === 43 || ch === 42 || ch === 62) {
        i = prev;
        continue;
      }
      if (ch === 41) {
        let d = prev;
        while (d > lastEnd && input.charCodeAt(d - 1) >= 48 && input.charCodeAt(d - 1) <= 57) {
          d -= 1;
        }
        if (d < prev) {
          i = d;
          continue;
        }
      }
      break;
    }
    if (matched) {
      count += 1;
      lastEnd = match.index + match[0].length;
    }
  }
  return count;
};

const COMBINED_NO_STEP = new RegExp(
  `(${PRESSURE_LOWER.source})|(${SCAFFOLDS_NO_STEP.source})|(?:${FOSSILS_COMMON.source})`,
  "g",
);

const countMatches = (input: string, pattern: RegExp): number => {
  let count = 0;
  pattern.lastIndex = 0;
  while (pattern.exec(input) !== null) count += 1;
  return count;
};

/** A skill's or instruction file's dated prompt patterns, as counts; none when nothing matched. */
export const datedPrompt = (
  source: string,
  text: string = stripMarkdownCode(source),
): { dated?: DatedPrompt } => {
  if (!text) return {};
  const lower = text.toLowerCase();
  let pressure =
    countMatches(text, PRESSURE_EXACT) +
    (lower.includes("be too ") ? countMatches(lower, PRESSURE_BE_TOO) : 0);
  let scaffolds = 0;
  let fossils =
    (lower.includes("no bullet") || lower.includes("no header") ? countNoFormat(lower) : 0) +
    (lower.includes("agent") || lower.includes("delegat")
      ? countMatches(lower, FOSSILS_DELEGATE)
      : 0);
  if (lower.includes("step-by-step") || lower.includes("step by step")) {
    pressure += countMatches(lower, PRESSURE_LOWER);
    scaffolds += countMatches(lower, SCAFFOLDS_WITH_STEP) + countMatches(lower, SCAFFOLDS_OTHER);
    fossils += countMatches(lower, FOSSILS_COMMON);
  } else {
    COMBINED_NO_STEP.lastIndex = 0;
    for (
      let match = COMBINED_NO_STEP.exec(lower);
      match !== null;
      match = COMBINED_NO_STEP.exec(lower)
    ) {
      if (match[1] !== undefined) pressure += 1;
      else if (match[2] !== undefined) scaffolds += 1;
      else fossils += 1;
    }
  }
  return pressure + scaffolds + fossils ? { dated: { pressure, scaffolds, fossils } } : {};
};
