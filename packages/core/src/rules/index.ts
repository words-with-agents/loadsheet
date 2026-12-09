import type { RuleId } from "@loadsheet/schema";
import { cacheOff } from "./cache-off.ts";
import { cacheTtl } from "./cache-ttl.ts";
import { datedPrompt } from "./dated-prompt.ts";
import { deadOverride } from "./dead-override.ts";
import { deadPack } from "./dead-pack.ts";
import { deadSkill } from "./dead-skill.ts";
import { drift } from "./drift.ts";
import { duplicate } from "./duplicate.ts";
import { expensiveDescription } from "./expensive-description.ts";
import { harnessMismatch } from "./harness-mismatch.ts";
import { heavyInstructions } from "./heavy-instructions.ts";
import { heavyMemory } from "./heavy-memory.ts";
import { heavySkill } from "./heavy-skill.ts";
import { idleMcp } from "./idle-mcp.ts";
import { invisibleSkill } from "./invisible-skill.ts";
import { manualOnly } from "./manual-only.ts";
import { missingReference } from "./missing-reference.ts";
import { oversizedSubagent } from "./oversized-subagent.ts";
import { pullWaiting } from "./pull-waiting.ts";
import type { Rule } from "./rule.ts";
import { shortHistory } from "./short-history.ts";
import { staleMemory } from "./stale-memory.ts";
import { unparsedFrontmatter } from "./unparsed-frontmatter.ts";

/** The rules that run, by id. Adding one is a file in this folder and a line here. */
export const rules: { [R in RuleId]: Rule<R> } = {
  "invisible-skill": invisibleSkill,
  "dead-skill": deadSkill,
  "manual-only": manualOnly,
  "expensive-description": expensiveDescription,
  "dead-pack": deadPack,
  duplicate,
  "heavy-instructions": heavyInstructions,
  "dated-prompt": datedPrompt,
  "missing-reference": missingReference,
  "heavy-memory": heavyMemory,
  "stale-memory": staleMemory,
  "idle-mcp": idleMcp,
  "harness-mismatch": harnessMismatch,
  drift,
  "short-history": shortHistory,
  "cache-ttl": cacheTtl,
  "cache-off": cacheOff,
  "heavy-skill": heavySkill,
  "oversized-subagent": oversizedSubagent,
  "pull-waiting": pullWaiting,
  "unparsed-frontmatter": unparsedFrontmatter,
  "dead-override": deadOverride,
};
