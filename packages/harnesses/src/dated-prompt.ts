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
const FOSSILS_NO_FORMAT =
  /(?:^|[.!?;][ \t]+)[ \t]*(?:(?:[-+*>]|\d+[.)])[ \t]+)*no (?:bullets?(?: points?)?|headers?)\b(?=[ \t]*(?:[.!?;,:]|$)|[ \t]+(?:in|or|and)\b)/gm;
const FOSSILS_DELEGATE =
  /\b(?:by default|always|every|goes to)\W+(?:\w+\W+){0,3}(?:sub-?agents?|delegat)/g;

const matches = (input: string, pattern: RegExp) => input.match(pattern)?.length ?? 0;

/** A skill's or instruction file's dated prompt patterns, as counts; none when nothing matched. */
export const datedPrompt = (
  source: string,
  text: string = stripMarkdownCode(source),
): { dated?: DatedPrompt } => {
  if (!text) return {};
  const lower = text.toLowerCase();
  const pressure =
    matches(text, PRESSURE_EXACT) +
    matches(lower, PRESSURE_LOWER) +
    (lower.includes("be too ") ? matches(lower, PRESSURE_BE_TOO) : 0);
  const scaffolds = lower.includes("step")
    ? matches(lower, SCAFFOLDS_WITH_STEP) + matches(lower, SCAFFOLDS_OTHER)
    : matches(lower, SCAFFOLDS_NO_STEP);
  const fossils =
    matches(lower, FOSSILS_COMMON) +
    (lower.includes("no bullet") || lower.includes("no header")
      ? matches(lower, FOSSILS_NO_FORMAT)
      : 0) +
    (lower.includes("agent") || lower.includes("delegat") ? matches(lower, FOSSILS_DELEGATE) : 0);
  return pressure + scaffolds + fossils ? { dated: { pressure, scaffolds, fossils } } : {};
};
