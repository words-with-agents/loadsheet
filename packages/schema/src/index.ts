import { readScan } from "./direct-scan.ts";
import { parser } from "./parser.ts";
import { direct } from "./read.ts";
import { RULES } from "./helpers.ts";
import { parseReport, SchemaError, type SchemaIssue } from "./report.ts";
import {
  ConfigSchema,
  getConfigSchema,
  getScanSchema,
  ReportSchema,
  ScanSchema,
} from "./schemas.ts";
import type {
  Config,
  ResolvedConfig,
  Scan,
  UsageAgent,
  UsageAgentNode,
  UsageLimitCell,
} from "./types.ts";

export type * from "./types.ts";
export {
  ACTIVITY_SECONDS,
  DATED_STATE,
  isProjectKey,
  isRepositoryKey,
  joinRuns,
  MAX_FILE_BYTES,
  MEMORY_ARCHIVABLE_FRONTMATTER,
  MEMORY_FRONTMATTER,
  MEMORY_FRONTMATTER_START,
  orgOf,
  parseId,
  refId,
  RULES,
  RUN_GAP_SECONDS,
  shareableReport,
  SIGNALS,
  STALE_MEMORY_DAYS,
  titleKey,
  TURN_LENGTH_SECONDS,
} from "./helpers.ts";
export { ConfigSchema, parseReport, ReportSchema, ScanSchema, SchemaError, type SchemaIssue };

/** Retain metadata for the active lanes and close the tree over their known openers. */
export const retainUsageAgents = (
  agents: readonly UsageAgent[],
  tree: readonly UsageAgentNode[],
  ran: (agent: UsageAgentNode) => boolean,
): { agents?: UsageAgent[]; agentTree?: UsageAgentNode[] } => {
  // Keep the first position and last value of a repeated node, even across interleaved threads.
  const nodes: UsageAgentNode[] = [];
  // Each node can add at most one missing parent.
  const kept = new Uint8Array(tree.length * 2);
  type Slots = Map<string, number>;
  const threads = new Map<string, Map<string, Slots>>();
  let lastHarness: string | undefined;
  let lastId: string | undefined;
  let byId: Map<string, Slots>;
  let slots: Slots;
  const thread = ({ harness, id }: UsageAgentNode) => {
    if (harness !== lastHarness) {
      lastHarness = harness;
      const known = threads.get(harness);
      byId = known ?? new Map();
      if (!known) threads.set(harness, byId);
      lastId = undefined;
    }
    if (id !== lastId) {
      lastId = id;
      const known = byId.get(id);
      slots = known ?? new Map();
      if (!known) byId.set(id, slots);
    }
    return slots;
  };

  for (const node of tree) {
    const known = thread(node);
    const slot = known.get(node.agent);
    if (slot === undefined) {
      known.set(node.agent, nodes.length);
      nodes.push(node);
    } else nodes[slot] = node;
  }
  const unique = nodes.length === tree.length;
  for (let i = 0; i < tree.length; i++) {
    let each = tree[i]!;
    if (!ran(each)) continue;
    let slot = unique ? i : thread(each).get(each.agent)!;
    while (!kept[slot]) {
      kept[slot] = 1;
      if (!each.parent) break;
      const known = thread(each);
      const parent = known.get(each.parent);
      if (parent === undefined) {
        known.set(each.parent, nodes.length);
        kept[nodes.length] = 1;
        nodes.push({ harness: each.harness, id: each.id, agent: each.parent });
        break;
      }
      slot = parent;
      each = nodes[slot]!;
    }
  }
  const types = agents.filter((agent) => {
    if (ran(agent)) return true;
    const slot = threads.get(agent.harness)?.get(agent.id)?.get(agent.agent);
    return slot !== undefined && kept[slot];
  });
  const ancestry = nodes.filter((_, slot) => kept[slot]);
  return {
    ...(types.length ? { agents: types } : {}),
    ...(ancestry.length ? { agentTree: ancestry } : {}),
  };
};

export const mergeUsageLimit = (into: UsageLimitCell, from: UsageLimitCell): void => {
  into.reached += from.reached;
  if (from.usedPercent === undefined || from.at === undefined) return;
  const later =
    into.at === undefined ||
    into.usedPercent === undefined ||
    from.at > into.at ||
    (from.at === into.at &&
      (from.usedPercent > into.usedPercent ||
        (from.usedPercent === into.usedPercent && (from.resetsAt ?? -1) > (into.resetsAt ?? -1))));
  if (later) {
    into.usedPercent = from.usedPercent;
    into.at = from.at;
    if (from.resetsAt === undefined) delete into.resetsAt;
    else into.resetsAt = from.resetsAt;
  }
  into.peakUsedPercent = Math.max(
    into.peakUsedPercent ?? 0,
    from.peakUsedPercent ?? 0,
    from.usedPercent,
  );
};

const scan = /* @__PURE__ */ direct(readScan, parser(getScanSchema, "Scan"));

/** Validates a Scan; keeps unknown keys by default, or strips them when `strip` is true. */
export const parseScan = (input: unknown, options?: { strip?: boolean }): Scan =>
  scan(input, options?.strip === true);

/** Validates a config file; a key it does not know is an error. */
export const parseConfig: (input: unknown) => Config = /* @__PURE__ */ parser(
  getConfigSchema,
  "config",
);

const DEFAULT_RULES: ResolvedConfig["rules"] = {
  "invisible-skill": { enabled: true, minSessions: 5, bareShare: 0.5 },
  "dead-skill": { enabled: true, minSessions: 20, minDays: 14 },
  "manual-only": { enabled: true, minUserUses: 3 },
  "expensive-description": { enabled: true, maxChars: 300 },
  "dead-pack": { enabled: true, minSkills: 5 },
  duplicate: { enabled: true },
  "heavy-instructions": { enabled: true, maxChars: 12000 },
  "dated-prompt": { enabled: true, minPressure: 3 },
  "missing-reference": { enabled: true },
  "idle-mcp": { enabled: true, minSessions: 20 },
  "harness-mismatch": { enabled: true, minSessions: 1 },
  drift: { enabled: true },
  "short-history": { enabled: true, minDays: 30 },
  "cache-ttl": { enabled: true },
  "cache-off": { enabled: true },
  "heavy-memory": { enabled: true, maxLines: 30, maxChars: 4000 },
  "stale-memory": { enabled: true, minFiles: 1 },
  "heavy-skill": { enabled: true, maxChars: 6000, minLoads: 20 },
  "oversized-subagent": { enabled: true, maxContext: 100000, minRequests: 500 },
  "pull-waiting": { enabled: true, maxWakes: 8, minThreads: 10 },
  "unparsed-frontmatter": { enabled: true },
  "dead-override": { enabled: true },
};

const cloneDefaultRules = (): ResolvedConfig["rules"] => ({
  "invisible-skill": { ...DEFAULT_RULES["invisible-skill"] },
  "dead-skill": { ...DEFAULT_RULES["dead-skill"] },
  "manual-only": { ...DEFAULT_RULES["manual-only"] },
  "expensive-description": { ...DEFAULT_RULES["expensive-description"] },
  "dead-pack": { ...DEFAULT_RULES["dead-pack"] },
  duplicate: { ...DEFAULT_RULES.duplicate },
  "heavy-instructions": { ...DEFAULT_RULES["heavy-instructions"] },
  "dated-prompt": { ...DEFAULT_RULES["dated-prompt"] },
  "missing-reference": { ...DEFAULT_RULES["missing-reference"] },
  "idle-mcp": { ...DEFAULT_RULES["idle-mcp"] },
  "harness-mismatch": { ...DEFAULT_RULES["harness-mismatch"] },
  drift: { ...DEFAULT_RULES.drift },
  "short-history": { ...DEFAULT_RULES["short-history"] },
  "cache-ttl": { ...DEFAULT_RULES["cache-ttl"] },
  "cache-off": { ...DEFAULT_RULES["cache-off"] },
  "heavy-memory": { ...DEFAULT_RULES["heavy-memory"] },
  "stale-memory": { ...DEFAULT_RULES["stale-memory"] },
  "heavy-skill": { ...DEFAULT_RULES["heavy-skill"] },
  "oversized-subagent": { ...DEFAULT_RULES["oversized-subagent"] },
  "pull-waiting": { ...DEFAULT_RULES["pull-waiting"] },
  "unparsed-frontmatter": { ...DEFAULT_RULES["unparsed-frontmatter"] },
  "dead-override": { ...DEFAULT_RULES["dead-override"] },
});

/** Applies every default to a config. The result shares no objects with its input or the defaults. */
export const resolveConfig = (config: Config = {}): ResolvedConfig => {
  const rules = cloneDefaultRules();
  for (const rule of RULES) {
    const override = config.rules?.[rule];
    if (override === false) rules[rule].enabled = false;
    else if (override) {
      // An option set to undefined keeps its default.
      const set = Object.entries<unknown>(override).filter(([, value]) => value !== undefined);
      Object.assign(rules[rule], Object.fromEntries(set));
    }
  }
  const resolved: ResolvedConfig = {
    window: config.window ?? 30,
    via: { include: [...(config.via?.include ?? [])], exclude: [...(config.via?.exclude ?? [])] },
    ignore: [...(config.ignore ?? [])],
    rules,
  };
  if (config.harnesses) resolved.harnesses = [...config.harnesses];
  return resolved;
};

/** Every default: what an empty config resolves to. */
export const defaultConfig: ResolvedConfig = /* @__PURE__ */ resolveConfig();
