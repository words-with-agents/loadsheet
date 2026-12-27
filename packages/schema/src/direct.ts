// Generated from the Valibot schemas by test/generate.ts. Update with vp test packages/schema -u.
import * as helpers from "./helpers.ts";
import * as checks from "./checks.ts";
import * as read from "./read.ts";
// Inlined from valibot's ISO_TIMESTAMP_REGEX so direct readers have zero valibot dependency.
const ISO_TIMESTAMP_REGEX =
  /^\d{4}-(?:0[1-9]|1[0-2])-(?:[12]\d|0[1-9]|3[01])[T ](?:0\d|1\d|2[0-3])(?::[0-5]\d){2}(?:\.\d{1,9})?(?:Z| ?[+-](?:0\d|1\d|2[0-3])(?::?[0-5]\d)?)$/u;
export const readVersion = (x: unknown) => (x === 1 ? x : read.fail());
export const readTimestamp = (x: unknown) =>
  typeof x === "string" && ISO_TIMESTAMP_REGEX.test(x) && checks.timestampDay(x) ? x : read.fail();
const readReportMode = (x: unknown) =>
  x === "local" || x === "fleet" || x === "pack" ? x : read.fail();
export const readReportSource = /* @__PURE__ */ read.pattern(helpers.NOT_HOME, 1);
const readReportMachinesItem = /* @__PURE__ */ read.looseObj(
  { name: read.nonEmpty, reachable: read.boolean },
  { scannedAt: readTimestamp, error: read.string },
);
export const readWindow = (value: unknown, strip: read.Strip) => {
  if (!Array.isArray(value) || value.length !== 2) return read.fail();
  const out = strip === "inPlace" ? value : [];
  out[0] = read.day(value[0]);
  out[1] = read.day(value[1]);
  if (!checks.windowOrder(out as never)) read.fail();
  return out;
};
const readPositive = (x: unknown) =>
  typeof x === "number" && Number.isInteger(x) && x >= 1 ? x : read.fail();
const readHarnessIdsItem = /* @__PURE__ */ read.pattern(/^[a-z][a-z0-9-]*$/, 0);
const readEntrypointsItem = /* @__PURE__ */ read.pattern(helpers.ENTRYPOINT, 0);
const readResolvedConfigVia = /* @__PURE__ */ read.looseObj({
  include: [readEntrypointsItem],
  exclude: [readEntrypointsItem],
});
export const readId = /* @__PURE__ */ read.pattern(helpers.ITEM_ID, 0);
const readResolvedConfigRulesInvisibleSkillBareShare = (x: unknown) =>
  typeof x === "number" && x >= 0 && x <= 1 ? x : read.fail();
const readResolvedConfigRulesInvisibleSkill = /* @__PURE__ */ read.looseObj({
  enabled: read.boolean,
  minSessions: read.count,
  bareShare: readResolvedConfigRulesInvisibleSkillBareShare,
});
const readResolvedConfigRulesDeadSkill = /* @__PURE__ */ read.looseObj({
  enabled: read.boolean,
  minSessions: read.count,
  minDays: read.count,
});
const readResolvedConfigRulesManualOnly = /* @__PURE__ */ read.looseObj({
  enabled: read.boolean,
  minUserUses: read.count,
});
const readResolvedConfigRulesExpensiveDescription = /* @__PURE__ */ read.looseObj({
  enabled: read.boolean,
  maxChars: read.count,
});
const readResolvedConfigRulesDeadPack = /* @__PURE__ */ read.looseObj({
  enabled: read.boolean,
  minSkills: read.count,
});
const readResolvedConfigRulesDuplicate = /* @__PURE__ */ read.looseObj({ enabled: read.boolean });
const readResolvedConfigRulesDatedPrompt = /* @__PURE__ */ read.looseObj({
  enabled: read.boolean,
  minPressure: read.count,
});
const readResolvedConfigRulesIdleMcp = /* @__PURE__ */ read.looseObj({
  enabled: read.boolean,
  minSessions: read.count,
});
const readResolvedConfigRulesShortHistory = /* @__PURE__ */ read.looseObj({
  enabled: read.boolean,
  minDays: read.count,
});
const readResolvedConfigRulesHeavyMemory = /* @__PURE__ */ read.looseObj({
  enabled: read.boolean,
  maxLines: read.count,
  maxChars: read.count,
});
const readResolvedConfigRulesStaleMemory = /* @__PURE__ */ read.looseObj({
  enabled: read.boolean,
  minFiles: read.count,
});
const readResolvedConfigRulesHeavySkill = /* @__PURE__ */ read.looseObj({
  enabled: read.boolean,
  maxChars: read.count,
  minLoads: read.count,
});
const readResolvedConfigRulesOversizedSubagent = /* @__PURE__ */ read.looseObj({
  enabled: read.boolean,
  maxContext: read.count,
  minRequests: read.count,
});
const readResolvedConfigRulesPullWaiting = /* @__PURE__ */ read.looseObj({
  enabled: read.boolean,
  maxWakes: read.count,
  minThreads: read.count,
});
const readResolvedConfigRules = /* @__PURE__ */ read.looseObj({
  "invisible-skill": readResolvedConfigRulesInvisibleSkill,
  "dead-skill": readResolvedConfigRulesDeadSkill,
  "manual-only": readResolvedConfigRulesManualOnly,
  "expensive-description": readResolvedConfigRulesExpensiveDescription,
  "dead-pack": readResolvedConfigRulesDeadPack,
  duplicate: readResolvedConfigRulesDuplicate,
  "heavy-instructions": readResolvedConfigRulesExpensiveDescription,
  "dated-prompt": readResolvedConfigRulesDatedPrompt,
  "missing-reference": readResolvedConfigRulesDuplicate,
  "idle-mcp": readResolvedConfigRulesIdleMcp,
  "harness-mismatch": readResolvedConfigRulesIdleMcp,
  drift: readResolvedConfigRulesDuplicate,
  "short-history": readResolvedConfigRulesShortHistory,
  "cache-ttl": readResolvedConfigRulesDuplicate,
  "cache-off": readResolvedConfigRulesDuplicate,
  "heavy-memory": readResolvedConfigRulesHeavyMemory,
  "stale-memory": readResolvedConfigRulesStaleMemory,
  "heavy-skill": readResolvedConfigRulesHeavySkill,
  "oversized-subagent": readResolvedConfigRulesOversizedSubagent,
  "pull-waiting": readResolvedConfigRulesPullWaiting,
  "unparsed-frontmatter": readResolvedConfigRulesDuplicate,
  "dead-override": readResolvedConfigRulesDuplicate,
});
const readResolvedConfig = /* @__PURE__ */ read.looseObj(
  {
    window: readPositive,
    via: readResolvedConfigVia,
    ignore: [readId],
    rules: readResolvedConfigRules,
  },
  { usageWindow: readPositive, harnesses: [readHarnessIdsItem] },
);
const readCoverageSignalsListing = (x: unknown) =>
  x === "exact" || x === "inferred" || x === "none" ? x : read.fail();
const readCoverageSignals = /* @__PURE__ */ read.looseObj({
  listing: readCoverageSignalsListing,
  modelUse: readCoverageSignalsListing,
  userUse: readCoverageSignalsListing,
  instructions: readCoverageSignalsListing,
  mcp: readCoverageSignalsListing,
  tokens: readCoverageSignalsListing,
  usage: readCoverageSignalsListing,
  cacheTtl: readCoverageSignalsListing,
  turns: readCoverageSignalsListing,
  hours: readCoverageSignalsListing,
  tools: readCoverageSignalsListing,
  limits: readCoverageSignalsListing,
});
const readSettingsSettingsPath = /* @__PURE__ */ read.pattern(helpers.SETTINGS_PATH, 0);
const readSettingsCacheTtl = (x: unknown) => (x === "5m" || x === "1h" ? x : read.fail());
const readSettingsCacheTtlFrom = /* @__PURE__ */ read.pattern(helpers.KNOB, 0);
const readSettingsCaching = (x: unknown) => (x === "on" || x === "off" ? x : read.fail());
const readSettings = /* @__PURE__ */ read.looseObj(
  {},
  {
    settingsPath: readSettingsSettingsPath,
    cacheTtl: readSettingsCacheTtl,
    cacheTtlFrom: readSettingsCacheTtlFrom,
    subagentCacheTtl: readSettingsCacheTtl,
    caching: readSettingsCaching,
    cachingFrom: readSettingsCacheTtlFrom,
    retentionDays: read.count,
    docMaxBytes: read.count,
    autoCompact: read.boolean,
    autoCompactWindow: read.count,
    skillOverrides: [read.nonEmpty],
  },
);
const readCoverageUnreadItem = /* @__PURE__ */ read.pattern(helpers.STORE, 0);
const readBackfill = /* @__PURE__ */ read.looseObj(
  { store: readCoverageUnreadItem, firstDay: read.day, lastDay: read.day, sessions: read.count },
  undefined,
  [checks.backfillOrder],
);
export const readCoverage = /* @__PURE__ */ read.looseObj(
  {
    machine: read.nonEmpty,
    harness: read.nonEmpty,
    installed: read.boolean,
    sessions: read.count,
    versions: [read.string],
    signals: readCoverageSignals,
  },
  {
    firstDay: read.day,
    lastDay: read.day,
    contextWindow: readPositive,
    settings: readSettings,
    unread: [readCoverageUnreadItem],
    backfill: [readBackfill],
  },
);
const readReportSheetItemFixedTokensBasis = (x: unknown) =>
  x === "measured" || x === "estimated" ? x : read.fail();
const readReportSheetItemFixedTokens = /* @__PURE__ */ read.looseObj({
  value: read.count,
  basis: readReportSheetItemFixedTokensBasis,
});
const readRefKind = (x: unknown) =>
  x === "skill" || x === "instructions" || x === "mcp" || x === "subagent" || x === "memory"
    ? x
    : read.fail();
export const readRef = (value: unknown, strip: read.Strip) => {
  const row = read.object(value);
  let out: read.Row;
  if (strip === "inPlace") {
    readRefKind(row.kind);
    readReportSource(row.name);
    out = row;
  } else out = { kind: readRefKind(row.kind), name: readReportSource(row.name) };

  if (strip !== true) {
    let k = 0;
    for (const _ in row) k++;
    if (k !== 2) {
      if (strip === "inPlace") read.stripExtra(row, ["kind", "name"]);
      else read.copyExtra(row, out);
    }
  }
  return out;
};
export const readScope = (x: unknown) =>
  x === "user" || x === "project" || x === "plugin" ? x : read.fail();
export const readManagedBy = (x: unknown) =>
  x === "fleetrc" || x === "skills" || x === "plugin" || x === "hand" ? x : read.fail();
export const readInventoryPath = /* @__PURE__ */ read.pattern(helpers.NOT_HOME_PATH, 1);
const readLineListingsItem = (value: unknown) => {
  const row = read.object(value);
  const out: read.Row = {
    machine: readReportSource(row.machine),
    scope: readScope(row.scope),
    path: readInventoryPath(row.path),
    listed: read.count(row.listed),
  };

  if ("pack" in row) out.pack = row.pack === undefined ? undefined : readReportSource(row.pack);

  return out;
};
export const readChars = (value: unknown, strip: read.Strip) => {
  const row = read.object(value);
  let out: read.Row;
  if (strip === "inPlace") {
    read.count(row.listed);
    read.count(row.body);
    out = row;
  } else out = { listed: read.count(row.listed), body: read.count(row.body) };

  if (strip !== true) {
    let k = 0;
    for (const _ in row) k++;
    if (k !== 2) {
      if (strip === "inPlace") read.stripExtra(row, ["listed", "body"]);
      else read.copyExtra(row, out);
    }
  }
  return out;
};
const readLineExposure = /* @__PURE__ */ read.looseObj(
  { sessions: read.count, share: readResolvedConfigRulesInvisibleSkillBareShare, bare: read.count },
  undefined,
  [checks.exposure],
);
const readLineUse = /* @__PURE__ */ read.looseObj(
  { byModel: read.count, byUser: read.count },
  { lastUsed: read.day },
);
const readLine = (value: unknown, strip: read.Strip) => {
  const row = read.object(value);
  let out: read.Row;
  if (strip === "inPlace") {
    readId(row.item);
    readRef(row.ref, strip);
    read.array(row.machines, read.string, strip);
    readChars(row.chars, strip);
    readReportSheetItemFixedTokens(row.tokens, strip);
    readLineExposure(row.exposure, strip);
    readLineUse(row.use, strip);
    out = row;
  } else
    out = {
      item: readId(row.item),
      ref: readRef(row.ref, strip),
      machines: read.array(row.machines, read.string, strip),
      chars: readChars(row.chars, strip),
      tokens: readReportSheetItemFixedTokens(row.tokens, strip),
      exposure: readLineExposure(row.exposure, strip),
      use: readLineUse(row.use, strip),
    };
  let size = 7;
  if (row.scope !== undefined) {
    out.scope = readScope(row.scope);
    size++;
  }
  if (row.pack !== undefined) {
    out.pack = readReportSource(row.pack);
    size++;
  }
  if (row.managedBy !== undefined) {
    out.managedBy = readManagedBy(row.managedBy);
    size++;
  }
  if (row.listings !== undefined) {
    out.listings = read.array(row.listings, readLineListingsItem, strip);
    size++;
  }
  if (row.path !== undefined) {
    out.path = readInventoryPath(row.path);
    size++;
  }
  if (row.description !== undefined) {
    out.description = read.string(row.description);
    size++;
  }
  if (!checks.lineId(out as never)) read.fail();
  if (!checks.lineDescription(out as never)) read.fail();
  if (strip !== true) {
    let k = 0;
    for (const _ in row) k++;
    if (k !== size) {
      if (strip === "inPlace")
        read.stripExtra(row, [
          "item",
          "ref",
          "scope",
          "pack",
          "managedBy",
          "machines",
          "listings",
          "path",
          "chars",
          "tokens",
          "exposure",
          "use",
          "description",
        ]);
      else read.copyExtra(row, out);
    }
  }
  return out;
};
const readReportSheetItem = /* @__PURE__ */ read.looseObj(
  { harness: read.nonEmpty, sessions: read.count, lines: [readLine] },
  { fixedTokens: readReportSheetItemFixedTokens, contextWindow: readPositive },
);
const readReportFindingsItemId = /* @__PURE__ */ read.pattern(helpers.FINDING_ID, 0);
const readReportFindingsItemLevel = (x: unknown) =>
  x === "cut" || x === "fix" || x === "info" ? x : read.fail();
const readReportFindingsItemWhereItem = /* @__PURE__ */ read.looseObj({
  machine: read.nonEmpty,
  harness: read.nonEmpty,
});
export const readReportFindingsItemFrontmatterFilesItemStatus = (x: unknown) =>
  x === "lenient" || x === "invalid" ? x : read.fail();
const readReportFindingsItemFrontmatterFilesItem = /* @__PURE__ */ read.looseObj(
  {
    harness: read.nonEmpty,
    path: readInventoryPath,
    status: readReportFindingsItemFrontmatterFilesItemStatus,
  },
  { machine: read.nonEmpty },
);
const readReportFindingsItemEvidence = (x: unknown) => read.record(x, read.number);
const readReportFindingsItemFixesItemAction = (x: unknown) =>
  x === "remove" || x === "hide-from-model" || x === "shorten" || x === "dedupe" || x === "set"
    ? x
    : read.fail();
const readReportFindingsItemFixesItemSetValue = (x: unknown) =>
  typeof x === "string" || typeof x === "boolean" ? x : read.number(x);
const readReportFindingsItemFixesItemSet = /* @__PURE__ */ read.looseObj({
  key: read.nonEmpty,
  value: readReportFindingsItemFixesItemSetValue,
});
const readReportFindingsItemFixesItem = /* @__PURE__ */ read.looseObj(
  { action: readReportFindingsItemFixesItemAction, path: readInventoryPath },
  {
    machine: read.nonEmpty,
    harnesses: [read.nonEmpty],
    run: read.nonEmpty,
    managedBy: readManagedBy,
    pack: readReportSource,
    set: readReportFindingsItemFixesItemSet,
  },
  [checks.fixAction],
);
const readReportFindingsItem = /* @__PURE__ */ read.looseObj(
  {
    id: readReportFindingsItemId,
    rule: readHarnessIdsItem,
    level: readReportFindingsItemLevel,
    where: [readReportFindingsItemWhereItem],
    evidence: readReportFindingsItemEvidence,
    fixes: [readReportFindingsItemFixesItem],
  },
  {
    item: readId,
    pack: readReportSource,
    via: read.nonEmpty,
    frontmatterFiles: [readReportFindingsItemFrontmatterFilesItem],
    savesTokens: readReportSheetItemFixedTokens,
  },
  [checks.findingId],
);
const readReportSkippedItemReason = (x: unknown) =>
  x === "missing-signal" || x === "not-enough-data" ? x : read.fail();
const readReportSkippedItemMissingItem = (x: unknown) =>
  x === "listing" ||
  x === "modelUse" ||
  x === "userUse" ||
  x === "instructions" ||
  x === "mcp" ||
  x === "tokens" ||
  x === "usage" ||
  x === "cacheTtl" ||
  x === "turns" ||
  x === "hours" ||
  x === "tools" ||
  x === "limits"
    ? x
    : read.fail();
const readReportSkippedItem = /* @__PURE__ */ read.looseObj(
  { rule: readHarnessIdsItem, harness: read.nonEmpty, reason: readReportSkippedItemReason },
  { missing: [readReportSkippedItemMissingItem] },
);
const readUsageSessionCellProject = /* @__PURE__ */ read.pattern(helpers.PROJECT, 0);
const readUsageSessionCellThread = (x: unknown) =>
  x === "main" || x === "subagent" ? x : read.fail();
const readUsageSessionCell = (value: unknown, strip: read.Strip) => {
  const row = read.object(value);
  let out: read.Row;
  if (strip === "inPlace") {
    read.day(row.day);
    read.nonEmpty(row.harness);
    read.nonEmpty(row.via);
    readUsageSessionCellProject(row.project);
    readUsageSessionCellThread(row.thread);
    read.count(row.sessions);
    read.count(row.compacted);
    read.count(row.compactions);
    read.count(row.manualCompactions);
    out = row;
  } else
    out = {
      day: read.day(row.day),
      harness: read.nonEmpty(row.harness),
      via: read.nonEmpty(row.via),
      project: readUsageSessionCellProject(row.project),
      thread: readUsageSessionCellThread(row.thread),
      sessions: read.count(row.sessions),
      compacted: read.count(row.compacted),
      compactions: read.count(row.compactions),
      manualCompactions: read.count(row.manualCompactions),
    };
  let size = 9;
  if (row.spoke !== undefined) {
    out.spoke = read.count(row.spoke);
    size++;
  }
  if (row.yelled !== undefined) {
    out.yelled = read.count(row.yelled);
    size++;
  }
  if (!checks.compacted(out as never)) read.fail();
  if (!checks.sessionsSpoke(out as never)) read.fail();
  if (!checks.sessionsYelled(out as never)) read.fail();
  if (!checks.manualCompactions(out as never)) read.fail();
  if (strip !== true) {
    let k = 0;
    for (const _ in row) k++;
    if (k !== size) {
      if (strip === "inPlace")
        read.stripExtra(row, [
          "day",
          "harness",
          "via",
          "project",
          "thread",
          "sessions",
          "compacted",
          "compactions",
          "manualCompactions",
          "spoke",
          "yelled",
        ]);
      else read.copyExtra(row, out);
    }
  }
  return out;
};
const readUsageTokenCell = (value: unknown, strip: read.Strip) => {
  const row = read.object(value);
  let out: read.Row;
  if (strip === "inPlace") {
    read.day(row.day);
    read.nonEmpty(row.harness);
    read.nonEmpty(row.via);
    readUsageSessionCellProject(row.project);
    readUsageSessionCellThread(row.thread);
    readReportSource(row.model);
    read.count(row.requests);
    read.count(row.input);
    read.count(row.output);
    read.count(row.reasoning);
    read.count(row.cacheRead);
    read.count(row.cacheWrite);
    read.count(row.cacheWrite5m);
    read.count(row.cacheWrite1h);
    read.count(row.cacheRewrite);
    out = row;
  } else
    out = {
      day: read.day(row.day),
      harness: read.nonEmpty(row.harness),
      via: read.nonEmpty(row.via),
      project: readUsageSessionCellProject(row.project),
      thread: readUsageSessionCellThread(row.thread),
      model: readReportSource(row.model),
      requests: read.count(row.requests),
      input: read.count(row.input),
      output: read.count(row.output),
      reasoning: read.count(row.reasoning),
      cacheRead: read.count(row.cacheRead),
      cacheWrite: read.count(row.cacheWrite),
      cacheWrite5m: read.count(row.cacheWrite5m),
      cacheWrite1h: read.count(row.cacheWrite1h),
      cacheRewrite: read.count(row.cacheRewrite),
    };
  let size = 15;
  if (row.unsplit !== undefined) {
    out.unsplit = read.count(row.unsplit);
    size++;
  }
  if (row.activeSeconds !== undefined) {
    out.activeSeconds = read.count(row.activeSeconds);
    size++;
  }
  if (!checks.reasoning(out as never)) read.fail();
  if (!checks.cacheWrites(out as never)) read.fail();
  if (!checks.cacheRewrite(out as never)) read.fail();
  if (strip !== true) {
    let k = 0;
    for (const _ in row) k++;
    if (k !== size) {
      if (strip === "inPlace")
        read.stripExtra(row, [
          "day",
          "harness",
          "via",
          "project",
          "thread",
          "model",
          "requests",
          "input",
          "output",
          "reasoning",
          "cacheRead",
          "cacheWrite",
          "cacheWrite5m",
          "cacheWrite1h",
          "cacheRewrite",
          "unsplit",
          "activeSeconds",
        ]);
      else read.copyExtra(row, out);
    }
  }
  return out;
};
const readUsageTurnCellLonger = (value: unknown, strip: read.Strip) => {
  if (!Array.isArray(value) || value.length !== 10) return read.fail();

  const out: number[] = strip === "inPlace" ? value : Array<number>(10);
  let prev = Infinity;
  for (let i = 0; i < 10; i++) {
    const n: unknown = value[i];
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > prev) return read.fail();
    if (strip !== "inPlace") out[i] = n;
    prev = n;
  }

  return out;
};
const readUsageTurnCell = (value: unknown, strip: read.Strip) => {
  const row = read.object(value);
  let out: read.Row;
  if (strip === "inPlace") {
    read.day(row.day);
    read.nonEmpty(row.harness);
    read.nonEmpty(row.via);
    readUsageSessionCellProject(row.project);
    readUsageSessionCellThread(row.thread);
    read.count(row.turns);
    read.count(row.interrupted);
    read.count(row.timed);
    read.count(row.durationMs);
    read.count(row.toolCalls);
    read.count(row.withSubagents);
    out = row;
  } else
    out = {
      day: read.day(row.day),
      harness: read.nonEmpty(row.harness),
      via: read.nonEmpty(row.via),
      project: readUsageSessionCellProject(row.project),
      thread: readUsageSessionCellThread(row.thread),
      turns: read.count(row.turns),
      interrupted: read.count(row.interrupted),
      timed: read.count(row.timed),
      durationMs: read.count(row.durationMs),
      toolCalls: read.count(row.toolCalls),
      withSubagents: read.count(row.withSubagents),
    };
  let size = 11;
  if (row.longer !== undefined) {
    out.longer = readUsageTurnCellLonger(row.longer, strip);
    size++;
  }
  if (row.spoke !== undefined) {
    out.spoke = read.count(row.spoke);
    size++;
  }
  if (row.yelled !== undefined) {
    out.yelled = read.count(row.yelled);
    size++;
  }
  if (row.shouted !== undefined) {
    out.shouted = read.count(row.shouted);
    size++;
  }
  if (row.swore !== undefined) {
    out.swore = read.count(row.swore);
    size++;
  }
  if (row.thanked !== undefined) {
    out.thanked = read.count(row.thanked);
    size++;
  }
  if (!checks.longer(out as never)) read.fail();
  if (!checks.turnsSpoke(out as never)) read.fail();
  if (!checks.turnsYelled(out as never)) read.fail();
  if (!checks.shouted(out as never)) read.fail();
  if (!checks.thanked(out as never)) read.fail();
  if (strip !== true) {
    let k = 0;
    for (const _ in row) k++;
    if (k !== size) {
      if (strip === "inPlace")
        read.stripExtra(row, [
          "day",
          "harness",
          "via",
          "project",
          "thread",
          "turns",
          "interrupted",
          "timed",
          "durationMs",
          "toolCalls",
          "withSubagents",
          "longer",
          "spoke",
          "yelled",
          "shouted",
          "swore",
          "thanked",
        ]);
      else read.copyExtra(row, out);
    }
  }
  return out;
};
const readUsageHourCellHour = (x: unknown) =>
  typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= 23 ? x : read.fail();
const readUsageHourCell = (value: unknown, strip: read.Strip) => {
  const row = read.object(value);
  let out: read.Row;
  if (strip === "inPlace") {
    read.day(row.day);
    readUsageHourCellHour(row.hour);
    read.nonEmpty(row.harness);
    readUsageSessionCellThread(row.thread);
    read.count(row.requests);
    read.count(row.turns);
    out = row;
  } else
    out = {
      day: read.day(row.day),
      hour: readUsageHourCellHour(row.hour),
      harness: read.nonEmpty(row.harness),
      thread: readUsageSessionCellThread(row.thread),
      requests: read.count(row.requests),
      turns: read.count(row.turns),
    };
  let size = 6;
  if (row.activeSeconds !== undefined) {
    out.activeSeconds = read.count(row.activeSeconds);
    size++;
  }

  if (strip !== true) {
    let k = 0;
    for (const _ in row) k++;
    if (k !== size) {
      if (strip === "inPlace")
        read.stripExtra(row, [
          "day",
          "hour",
          "harness",
          "thread",
          "requests",
          "turns",
          "activeSeconds",
        ]);
      else read.copyExtra(row, out);
    }
  }
  return out;
};
const readUsageToolCellTool = /* @__PURE__ */ read.pattern(helpers.TOOL, 0);
const readUsageToolCell = (value: unknown, strip: read.Strip) => {
  const row = read.object(value);
  let out: read.Row;
  if (strip === "inPlace") {
    read.day(row.day);
    read.nonEmpty(row.harness);
    readUsageSessionCellThread(row.thread);
    readUsageToolCellTool(row.tool);
    read.count(row.calls);
    out = row;
  } else
    out = {
      day: read.day(row.day),
      harness: read.nonEmpty(row.harness),
      thread: readUsageSessionCellThread(row.thread),
      tool: readUsageToolCellTool(row.tool),
      calls: read.count(row.calls),
    };
  let size = 5;
  if (row.unattributedMcp !== undefined) {
    out.unattributedMcp = read.count(row.unattributedMcp);
    size++;
  }

  if (strip !== true) {
    let k = 0;
    for (const _ in row) k++;
    if (k !== size) {
      if (strip === "inPlace")
        read.stripExtra(row, ["day", "harness", "thread", "tool", "calls", "unattributedMcp"]);
      else read.copyExtra(row, out);
    }
  }
  return out;
};
const readUsageSkillCellItem = /* @__PURE__ */ read.pattern(helpers.SKILL_ID, 0);
const readUsageSkillCell = (value: unknown, strip: read.Strip) => {
  const row = read.object(value);
  let out: read.Row;
  if (strip === "inPlace") {
    read.day(row.day);
    read.nonEmpty(row.harness);
    read.nonEmpty(row.via);
    readUsageSessionCellProject(row.project);
    readUsageSessionCellThread(row.thread);
    readUsageSkillCellItem(row.item);
    read.count(row.calls);
    out = row;
  } else
    out = {
      day: read.day(row.day),
      harness: read.nonEmpty(row.harness),
      via: read.nonEmpty(row.via),
      project: readUsageSessionCellProject(row.project),
      thread: readUsageSessionCellThread(row.thread),
      item: readUsageSkillCellItem(row.item),
      calls: read.count(row.calls),
    };

  if (strip !== true) {
    let k = 0;
    for (const _ in row) k++;
    if (k !== 7) {
      if (strip === "inPlace")
        read.stripExtra(row, ["day", "harness", "via", "project", "thread", "item", "calls"]);
      else read.copyExtra(row, out);
    }
  }
  return out;
};
const readUsageLimitCellUsedPercent = (x: unknown) =>
  typeof x === "number" && x >= 0 ? x : read.fail();
const readUsageLimitCell = /* @__PURE__ */ read.looseObj(
  { day: read.day, harness: read.nonEmpty, windowMinutes: read.count, reached: read.count },
  {
    usedPercent: readUsageLimitCellUsedPercent,
    at: readUsageLimitCellUsedPercent,
    resetsAt: read.count,
    peakUsedPercent: readUsageLimitCellUsedPercent,
  },
);
const readUsageThreadCell = (value: unknown, strip: read.Strip) => {
  const row = read.object(value);
  let out: read.Row;
  if (strip === "inPlace") {
    read.day(row.day);
    read.nonEmpty(row.harness);
    read.nonEmpty(row.via);
    read.nonEmpty(row.project);
    read.nonEmpty(row.id);
    read.count(row.requests);
    read.count(row.tokens);
    out = row;
  } else
    out = {
      day: read.day(row.day),
      harness: read.nonEmpty(row.harness),
      via: read.nonEmpty(row.via),
      project: read.nonEmpty(row.project),
      id: read.nonEmpty(row.id),
      requests: read.count(row.requests),
      tokens: read.count(row.tokens),
    };

  if (strip !== true) {
    let k = 0;
    for (const _ in row) k++;
    if (k !== 7) {
      if (strip === "inPlace")
        read.stripExtra(row, ["day", "harness", "via", "project", "id", "requests", "tokens"]);
      else read.copyExtra(row, out);
    }
  }
  return out;
};
const readUsageTitle = (value: unknown, strip: read.Strip) => {
  const row = read.object(value);
  let out: read.Row;
  if (strip === "inPlace") {
    read.nonEmpty(row.harness);
    read.nonEmpty(row.id);
    read.nonEmpty(row.title);
    out = row;
  } else
    out = {
      harness: read.nonEmpty(row.harness),
      id: read.nonEmpty(row.id),
      title: read.nonEmpty(row.title),
    };

  if (strip !== true) {
    let k = 0;
    for (const _ in row) k++;
    if (k !== 3) {
      if (strip === "inPlace") read.stripExtra(row, ["harness", "id", "title"]);
      else read.copyExtra(row, out);
    }
  }
  return out;
};
const readUsagePullCellProject = /* @__PURE__ */ read.pattern(
  /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/,
  0,
);
const readUsagePullCell = /* @__PURE__ */ read.looseObj({
  day: read.day,
  harness: read.nonEmpty,
  via: read.nonEmpty,
  project: readUsagePullCellProject,
  model: read.nonEmpty,
  pulls: read.count,
  merged: read.count,
  closed: read.count,
  open: read.count,
  stale: read.count,
  mergeSeconds: read.count,
  mergedIn1h: read.count,
  mergedIn1d: read.count,
  checked: read.count,
  checkedMerged: read.count,
  commits: read.count,
  commitsAfterOpen: read.count,
  oneShot: read.count,
});
const readUsageActivityCellRuns = (value: unknown, strip: read.Strip) => {
  if (!Array.isArray(value) || value.length % 3 !== 0) return read.fail();
  const len = value.length;
  const out: number[] = strip === "inPlace" ? value : Array<number>(len);

  for (let i = 0; i < len; i++) {
    const n: unknown = value[i];
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > 8640000000000)
      return read.fail();
    if (strip !== "inPlace") out[i] = n;
  }

  return out;
};
const readUsageActivityCell = (value: unknown, strip: read.Strip) => {
  const row = read.object(value);
  let out: read.Row;
  if (strip === "inPlace") {
    read.nonEmpty(row.harness);
    read.nonEmpty(row.id);
    read.nonEmpty(row.via);
    read.nonEmpty(row.project);
    read.nonEmpty(row.model);
    readUsageActivityCellRuns(row.runs, strip);
    out = row;
  } else
    out = {
      harness: read.nonEmpty(row.harness),
      id: read.nonEmpty(row.id),
      via: read.nonEmpty(row.via),
      project: read.nonEmpty(row.project),
      model: read.nonEmpty(row.model),
      runs: readUsageActivityCellRuns(row.runs, strip),
    };
  let size = 6;
  if (row.agent !== undefined) {
    out.agent = read.nonEmpty(row.agent);
    size++;
  }

  if (strip !== true) {
    let k = 0;
    for (const _ in row) k++;
    if (k !== size) {
      if (strip === "inPlace")
        read.stripExtra(row, ["harness", "id", "via", "agent", "project", "model", "runs"]);
      else read.copyExtra(row, out);
    }
  }
  return out;
};
const readUsageAgent = (value: unknown, strip: read.Strip) => {
  const row = read.object(value);
  let out: read.Row;
  if (strip === "inPlace") {
    read.nonEmpty(row.harness);
    read.nonEmpty(row.id);
    read.nonEmpty(row.agent);
    read.nonEmpty(row.type);
    out = row;
  } else
    out = {
      harness: read.nonEmpty(row.harness),
      id: read.nonEmpty(row.id),
      agent: read.nonEmpty(row.agent),
      type: read.nonEmpty(row.type),
    };

  if (strip !== true) {
    let k = 0;
    for (const _ in row) k++;
    if (k !== 4) {
      if (strip === "inPlace") read.stripExtra(row, ["harness", "id", "agent", "type"]);
      else read.copyExtra(row, out);
    }
  }
  return out;
};
const readUsageAgentNode = (value: unknown, strip: read.Strip) => {
  const row = read.object(value);
  let out: read.Row;
  if (strip === "inPlace") {
    read.nonEmpty(row.harness);
    read.nonEmpty(row.id);
    read.nonEmpty(row.agent);
    out = row;
  } else
    out = {
      harness: read.nonEmpty(row.harness),
      id: read.nonEmpty(row.id),
      agent: read.nonEmpty(row.agent),
    };
  let size = 3;
  if (row.parent !== undefined) {
    out.parent = read.nonEmpty(row.parent);
    size++;
  }

  if (strip !== true) {
    let k = 0;
    for (const _ in row) k++;
    if (k !== size) {
      if (strip === "inPlace") read.stripExtra(row, ["harness", "id", "agent", "parent"]);
      else read.copyExtra(row, out);
    }
  }
  return out;
};
const readUsageSubagentCell = (value: unknown, strip: read.Strip) => {
  const row = read.object(value);
  let out: read.Row;
  if (strip === "inPlace") {
    read.day(row.day);
    read.nonEmpty(row.harness);
    read.nonEmpty(row.via);
    read.nonEmpty(row.type);
    read.nonEmpty(row.model);
    read.count(row.requests);
    read.count(row.context);
    out = row;
  } else
    out = {
      day: read.day(row.day),
      harness: read.nonEmpty(row.harness),
      via: read.nonEmpty(row.via),
      type: read.nonEmpty(row.type),
      model: read.nonEmpty(row.model),
      requests: read.count(row.requests),
      context: read.count(row.context),
    };

  if (strip !== true) {
    let k = 0;
    for (const _ in row) k++;
    if (k !== 7) {
      if (strip === "inPlace")
        read.stripExtra(row, ["day", "harness", "via", "type", "model", "requests", "context"]);
      else read.copyExtra(row, out);
    }
  }
  return out;
};
const readUsageWakeCell = (value: unknown, strip: read.Strip) => {
  const row = read.object(value);
  let out: read.Row;
  if (strip === "inPlace") {
    read.day(row.day);
    read.nonEmpty(row.harness);
    read.nonEmpty(row.via);
    read.nonEmpty(row.id);
    read.nonEmpty(row.kind);
    read.count(row.wakes);
    out = row;
  } else
    out = {
      day: read.day(row.day),
      harness: read.nonEmpty(row.harness),
      via: read.nonEmpty(row.via),
      id: read.nonEmpty(row.id),
      kind: read.nonEmpty(row.kind),
      wakes: read.count(row.wakes),
    };

  if (strip !== true) {
    let k = 0;
    for (const _ in row) k++;
    if (k !== 6) {
      if (strip === "inPlace")
        read.stripExtra(row, ["day", "harness", "via", "id", "kind", "wakes"]);
      else read.copyExtra(row, out);
    }
  }
  return out;
};
const readUsagePullSpendCell = /* @__PURE__ */ read.looseObj({
  day: read.day,
  harness: read.nonEmpty,
  via: read.nonEmpty,
  pulls: read.count,
  joined: read.count,
  tokens: read.count,
});
export const readUsage = /* @__PURE__ */ read.looseObj(
  { sessions: [readUsageSessionCell], tokens: [readUsageTokenCell] },
  {
    turns: [readUsageTurnCell],
    hours: [readUsageHourCell],
    tools: [readUsageToolCell],
    skills: [readUsageSkillCell],
    limits: [readUsageLimitCell],
    threads: [readUsageThreadCell],
    titles: [readUsageTitle],
    pulls: [readUsagePullCell],
    activity: [readUsageActivityCell],
    agents: [readUsageAgent],
    agentTree: [readUsageAgentNode],
    subagents: [readUsageSubagentCell],
    wakes: [readUsageWakeCell],
    pullSpend: [readUsagePullSpendCell],
  },
);
export const readReport = /* @__PURE__ */ read.looseObj(
  {
    schema: readVersion,
    tool: read.nonEmpty,
    generatedAt: readTimestamp,
    mode: readReportMode,
    machines: [readReportMachinesItem],
    window: readWindow,
    config: readResolvedConfig,
    coverage: [readCoverage],
    sheet: [readReportSheetItem],
    findings: [readReportFindingsItem],
    skipped: [readReportSkippedItem],
  },
  { source: readReportSource, usage: readUsage },
  [
    checks.packMachines,
    checks.packCoverage,
    checks.packLines,
    checks.packFindings,
    checks.packFixes,
    checks.machineFixes,
  ],
);
