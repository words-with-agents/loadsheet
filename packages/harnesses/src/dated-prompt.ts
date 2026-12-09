import type { DatedPrompt } from "@loadsheet/schema";

/**
 * Group 1 of the Claude Code prompt audit, from its "Signals" rows: 1a pressure language, 1b
 * reasoning scaffolds, 1d fossils. Only the rows a match in an instruction file settles: rows that
 * need the code around a request (`stop_sequences`, `temperature`), a context a regex cannot see
 * (image-reading prompts, a turn cadence, "attached to actual requirements") or a judgment the
 * audit leaves to a reader (hand-offs to "agents", who may be people, and bare `3.5`/`3.7`) are
 * left out. So is "think harder", a thinking keyword some agents act on, which the audit counts as
 * configuration in an agent's own files.
 */
const SIGNALS: Record<keyof DatedPrompt, RegExp[]> = {
  pressure: [
    /\b(?:MUST|NEVER|ALWAYS|CRITICAL|IMPORTANT)\b/gu,
    /!!/gu,
    /\byou (?:tend to|often|sometimes)\b/giu,
    /\bdon['’]?t be too \w+/giu,
    /\b(?:be|stay) (?:extra|very|especially) (?:careful|cautious)\b/giu,
    /\bdemanding (?:editor|reader|reviewer)\b/giu,
  ],
  scaffolds: [
    /\b(?:think|reason)(?:s|ing|ed)?\W+(?:\w+\W+){0,4}step[- ]by[- ]step|\btake a deep breath|\bwrite (?:out|down)(?: all of)? your (?:reasoning|thinking|working)|\bshow (?:all of )?your (?:reasoning|thinking|work|working)\b/giu,
    /\bthink less\b|\bdon['’]?t overthink|\bdo not think\b/giu,
    /<(?:scratchpad|thinking|brainstorm)>/giu,
    /\bevery [0-9]+ (?:tool calls|messages)\b/giu,
    /\bat most [0-9]+ (?:words|sentences)\b/giu,
  ],
  fossils: [
    /\bclaude-(?:2|3|instant)|\bclaude-(?:opus|sonnet)-4(?:-(?:0|1|2025)|@)/giu,
    /\bhold (?:all )?(?:findings|results)\b|\bdon['’]?t narrate\b|\bno interim\b/giu,
    /\binternal (?:XML )?tags\b|\bbefore (?:each|a) tool call\b/giu,
    /\bnever use (?:bullets|headers|bold)\b|\bno (?:bullet|header)/giu,
    /\b(?:by default|always|every|goes to)\W+(?:\w+\W+){0,3}(?:sub-?agents?|delegat)/giu,
    /\bfan(?:s|ning)? out\b/giu,
    /\b(?:orchestrator|lead|coordinator) (?:never|must not|does not|doesn['’]t) (?:write|edit|code|implement)/giu,
    /\bdouble-?check|\bre-?verify|\bverify (?:twice|again|your work)\b/giu,
    /\byou (?:only )?have (?:only |about |around )?[0-9][0-9,.]*k? (?:more )?(?:seconds?|minutes?|hours?|tokens)|\brun(?:ning)? (?:out of|low on) (?:time|context|tokens)|\b(?:have limited|short on) (?:time|context|tokens)|\b(?:time|context) is (?:limited|short)\b|\btokens are limited\b|\$[0-9][0-9,.]* (?:budget|limit)|\b(?:budget|limit) (?:is|of) \$[0-9][0-9,.]*/giu,
  ],
};

const FENCE = /^ {0,3}(`{3,}|~{3,})/u;
const INLINE_CODE = /(`+)[^`]*?\1/gu;

/** Markdown without its fenced code blocks and inline code, where commands and tool input sit. */
const prose = (source: string) => {
  const kept: string[] = [];
  let fence: string | undefined;
  for (const line of source.split("\n")) {
    const open = FENCE.exec(line)?.[1];
    if (fence === undefined) {
      if (open) fence = open;
      else kept.push(line.replace(INLINE_CODE, " "));
    } else if (open?.startsWith(fence) && !line.trim().slice(open.length)) fence = undefined;
  }
  return kept.join("\n");
};

/** A skill's or instruction file's dated prompt patterns, as counts; none when nothing matched. */
export const datedPrompt = (source: string): { dated?: DatedPrompt } => {
  const text = prose(source);
  const count = (patterns: RegExp[]) =>
    patterns.reduce((sum, pattern) => sum + (text.match(pattern)?.length ?? 0), 0);
  const dated = {
    pressure: count(SIGNALS.pressure),
    scaffolds: count(SIGNALS.scaffolds),
    fossils: count(SIGNALS.fossils),
  };
  return dated.pressure + dated.scaffolds + dated.fossils ? { dated } : {};
};
