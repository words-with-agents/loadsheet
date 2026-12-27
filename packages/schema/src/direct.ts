// Generated from the Valibot schemas by test/generate.ts. Update with vp test packages/schema -u.
import { ISO_TIMESTAMP_REGEX } from "valibot";
import * as helpers from "./helpers.ts";
import * as checks from "./checks.ts";
import * as read from "./read.ts";
export const readVersion = (x: unknown) => (x === 1 ? x : read.fail());
export const readTimestamp = (x: unknown) =>
  typeof x === "string" && ISO_TIMESTAMP_REGEX.test(x) && checks.timestampDay(x) ? x : read.fail();
const readReportMode = (x: unknown) =>
  x === "local" || x === "fleet" || x === "pack" ? x : read.fail();
export const readReportSource = /* @__PURE__ */ read.pattern(helpers.NOT_HOME, 1);
const readReportMachinesItem = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = { name: read.nonEmpty(row.name), reachable: read.boolean(row.reachable) };
  let size = 2;
  if (row.scannedAt !== undefined) {
    out.scannedAt = readTimestamp(row.scannedAt);
    size++;
  }
  if (row.error !== undefined) {
    out.error = read.string(row.error);
    size++;
  }

  return read.loose(row, out, strip, size);
};
export const readWindow = (value: unknown) => {
  if (!Array.isArray(value) || value.length !== 2) return read.fail();
  const out = [read.day(value[0]), read.day(value[1])];
  read.check(out, checks.windowOrder);
  return out;
};
const readPositive = (x: unknown) =>
  typeof x === "number" && Number.isInteger(x) && x >= 1 ? x : read.fail();
const readHarnessIdsItem = /* @__PURE__ */ read.pattern(/^[a-z][a-z0-9-]*$/, 0);
const readEntrypointsItem = /* @__PURE__ */ read.pattern(helpers.ENTRYPOINT, 0);
const readResolvedConfigVia = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    include: read.array(row.include, readEntrypointsItem, strip),
    exclude: read.array(row.exclude, readEntrypointsItem, strip),
  };

  return read.loose(row, out, strip, 2);
};
export const readId = /* @__PURE__ */ read.pattern(helpers.ITEM_ID, 0);
const readResolvedConfigRulesInvisibleSkillBareShare = (x: unknown) =>
  typeof x === "number" && x >= 0 && x <= 1 ? x : read.fail();
const readResolvedConfigRulesInvisibleSkill = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    enabled: read.boolean(row.enabled),
    minSessions: read.count(row.minSessions),
    bareShare: readResolvedConfigRulesInvisibleSkillBareShare(row.bareShare),
  };

  return read.loose(row, out, strip, 3);
};
const readResolvedConfigRulesDeadSkill = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    enabled: read.boolean(row.enabled),
    minSessions: read.count(row.minSessions),
    minDays: read.count(row.minDays),
  };

  return read.loose(row, out, strip, 3);
};
const readResolvedConfigRulesManualOnly = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    enabled: read.boolean(row.enabled),
    minUserUses: read.count(row.minUserUses),
  };

  return read.loose(row, out, strip, 2);
};
const readResolvedConfigRulesExpensiveDescription = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = { enabled: read.boolean(row.enabled), maxChars: read.count(row.maxChars) };

  return read.loose(row, out, strip, 2);
};
const readResolvedConfigRulesDeadPack = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    enabled: read.boolean(row.enabled),
    minSkills: read.count(row.minSkills),
  };

  return read.loose(row, out, strip, 2);
};
const readResolvedConfigRulesDuplicate = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = { enabled: read.boolean(row.enabled) };

  return read.loose(row, out, strip, 1);
};
const readResolvedConfigRulesDatedPrompt = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    enabled: read.boolean(row.enabled),
    minPressure: read.count(row.minPressure),
  };

  return read.loose(row, out, strip, 2);
};
const readResolvedConfigRulesIdleMcp = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    enabled: read.boolean(row.enabled),
    minSessions: read.count(row.minSessions),
  };

  return read.loose(row, out, strip, 2);
};
const readResolvedConfigRulesShortHistory = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = { enabled: read.boolean(row.enabled), minDays: read.count(row.minDays) };

  return read.loose(row, out, strip, 2);
};
const readResolvedConfigRulesHeavyMemory = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    enabled: read.boolean(row.enabled),
    maxLines: read.count(row.maxLines),
    maxChars: read.count(row.maxChars),
  };

  return read.loose(row, out, strip, 3);
};
const readResolvedConfigRulesStaleMemory = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = { enabled: read.boolean(row.enabled), minFiles: read.count(row.minFiles) };

  return read.loose(row, out, strip, 2);
};
const readResolvedConfigRulesHeavySkill = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    enabled: read.boolean(row.enabled),
    maxChars: read.count(row.maxChars),
    minLoads: read.count(row.minLoads),
  };

  return read.loose(row, out, strip, 3);
};
const readResolvedConfigRulesOversizedSubagent = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    enabled: read.boolean(row.enabled),
    maxContext: read.count(row.maxContext),
    minRequests: read.count(row.minRequests),
  };

  return read.loose(row, out, strip, 3);
};
const readResolvedConfigRulesPullWaiting = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    enabled: read.boolean(row.enabled),
    maxWakes: read.count(row.maxWakes),
    minThreads: read.count(row.minThreads),
  };

  return read.loose(row, out, strip, 3);
};
const readResolvedConfigRules = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    "invisible-skill": readResolvedConfigRulesInvisibleSkill(row["invisible-skill"], strip),
    "dead-skill": readResolvedConfigRulesDeadSkill(row["dead-skill"], strip),
    "manual-only": readResolvedConfigRulesManualOnly(row["manual-only"], strip),
    "expensive-description": readResolvedConfigRulesExpensiveDescription(
      row["expensive-description"],
      strip,
    ),
    "dead-pack": readResolvedConfigRulesDeadPack(row["dead-pack"], strip),
    duplicate: readResolvedConfigRulesDuplicate(row.duplicate, strip),
    "heavy-instructions": readResolvedConfigRulesExpensiveDescription(
      row["heavy-instructions"],
      strip,
    ),
    "dated-prompt": readResolvedConfigRulesDatedPrompt(row["dated-prompt"], strip),
    "missing-reference": readResolvedConfigRulesDuplicate(row["missing-reference"], strip),
    "idle-mcp": readResolvedConfigRulesIdleMcp(row["idle-mcp"], strip),
    "harness-mismatch": readResolvedConfigRulesIdleMcp(row["harness-mismatch"], strip),
    drift: readResolvedConfigRulesDuplicate(row.drift, strip),
    "short-history": readResolvedConfigRulesShortHistory(row["short-history"], strip),
    "cache-ttl": readResolvedConfigRulesDuplicate(row["cache-ttl"], strip),
    "cache-off": readResolvedConfigRulesDuplicate(row["cache-off"], strip),
    "heavy-memory": readResolvedConfigRulesHeavyMemory(row["heavy-memory"], strip),
    "stale-memory": readResolvedConfigRulesStaleMemory(row["stale-memory"], strip),
    "heavy-skill": readResolvedConfigRulesHeavySkill(row["heavy-skill"], strip),
    "oversized-subagent": readResolvedConfigRulesOversizedSubagent(
      row["oversized-subagent"],
      strip,
    ),
    "pull-waiting": readResolvedConfigRulesPullWaiting(row["pull-waiting"], strip),
    "unparsed-frontmatter": readResolvedConfigRulesDuplicate(row["unparsed-frontmatter"], strip),
    "dead-override": readResolvedConfigRulesDuplicate(row["dead-override"], strip),
  };

  return read.loose(row, out, strip, 22);
};
const readResolvedConfig = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    window: readPositive(row.window),
    via: readResolvedConfigVia(row.via, strip),
    ignore: read.array(row.ignore, readId, strip),
    rules: readResolvedConfigRules(row.rules, strip),
  };
  let size = 4;
  if (row.usageWindow !== undefined) {
    out.usageWindow = readPositive(row.usageWindow);
    size++;
  }
  if (row.harnesses !== undefined) {
    out.harnesses = read.array(row.harnesses, readHarnessIdsItem, strip);
    size++;
  }

  return read.loose(row, out, strip, size);
};
const readCoverageSignalsListing = (x: unknown) =>
  x === "exact" || x === "inferred" || x === "none" ? x : read.fail();
const readCoverageSignals = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    listing: readCoverageSignalsListing(row.listing),
    modelUse: readCoverageSignalsListing(row.modelUse),
    userUse: readCoverageSignalsListing(row.userUse),
    instructions: readCoverageSignalsListing(row.instructions),
    mcp: readCoverageSignalsListing(row.mcp),
    tokens: readCoverageSignalsListing(row.tokens),
    usage: readCoverageSignalsListing(row.usage),
    cacheTtl: readCoverageSignalsListing(row.cacheTtl),
    turns: readCoverageSignalsListing(row.turns),
    hours: readCoverageSignalsListing(row.hours),
    tools: readCoverageSignalsListing(row.tools),
    limits: readCoverageSignalsListing(row.limits),
  };

  return read.loose(row, out, strip, 12);
};
const readSettingsSettingsPath = /* @__PURE__ */ read.pattern(helpers.SETTINGS_PATH, 0);
const readSettingsCacheTtl = (x: unknown) => (x === "5m" || x === "1h" ? x : read.fail());
const readSettingsCacheTtlFrom = /* @__PURE__ */ read.pattern(helpers.KNOB, 0);
const readSettingsCaching = (x: unknown) => (x === "on" || x === "off" ? x : read.fail());
const readSettings = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {};
  let size = 0;
  if (row.settingsPath !== undefined) {
    out.settingsPath = readSettingsSettingsPath(row.settingsPath);
    size++;
  }
  if (row.cacheTtl !== undefined) {
    out.cacheTtl = readSettingsCacheTtl(row.cacheTtl);
    size++;
  }
  if (row.cacheTtlFrom !== undefined) {
    out.cacheTtlFrom = readSettingsCacheTtlFrom(row.cacheTtlFrom);
    size++;
  }
  if (row.subagentCacheTtl !== undefined) {
    out.subagentCacheTtl = readSettingsCacheTtl(row.subagentCacheTtl);
    size++;
  }
  if (row.caching !== undefined) {
    out.caching = readSettingsCaching(row.caching);
    size++;
  }
  if (row.cachingFrom !== undefined) {
    out.cachingFrom = readSettingsCacheTtlFrom(row.cachingFrom);
    size++;
  }
  if (row.retentionDays !== undefined) {
    out.retentionDays = read.count(row.retentionDays);
    size++;
  }
  if (row.docMaxBytes !== undefined) {
    out.docMaxBytes = read.count(row.docMaxBytes);
    size++;
  }
  if (row.autoCompact !== undefined) {
    out.autoCompact = read.boolean(row.autoCompact);
    size++;
  }
  if (row.autoCompactWindow !== undefined) {
    out.autoCompactWindow = read.count(row.autoCompactWindow);
    size++;
  }
  if (row.skillOverrides !== undefined) {
    out.skillOverrides = read.array(row.skillOverrides, read.nonEmpty, strip);
    size++;
  }

  return read.loose(row, out, strip, size);
};
const readCoverageUnreadItem = /* @__PURE__ */ read.pattern(helpers.STORE, 0);
const readBackfill = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    store: readCoverageUnreadItem(row.store),
    firstDay: read.day(row.firstDay),
    lastDay: read.day(row.lastDay),
    sessions: read.count(row.sessions),
  };

  read.check(out, checks.backfillOrder);
  return read.loose(row, out, strip, 4);
};
export const readCoverage = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    machine: read.nonEmpty(row.machine),
    harness: read.nonEmpty(row.harness),
    installed: read.boolean(row.installed),
    sessions: read.count(row.sessions),
    versions: read.array(row.versions, read.string, strip),
    signals: readCoverageSignals(row.signals, strip),
  };
  let size = 6;
  if (row.firstDay !== undefined) {
    out.firstDay = read.day(row.firstDay);
    size++;
  }
  if (row.lastDay !== undefined) {
    out.lastDay = read.day(row.lastDay);
    size++;
  }
  if (row.contextWindow !== undefined) {
    out.contextWindow = readPositive(row.contextWindow);
    size++;
  }
  if (row.settings !== undefined) {
    out.settings = readSettings(row.settings, strip);
    size++;
  }
  if (row.unread !== undefined) {
    out.unread = read.array(row.unread, readCoverageUnreadItem, strip);
    size++;
  }
  if (row.backfill !== undefined) {
    out.backfill = read.array(row.backfill, readBackfill, strip);
    size++;
  }

  return read.loose(row, out, strip, size);
};
const readReportSheetItemFixedTokensBasis = (x: unknown) =>
  x === "measured" || x === "estimated" ? x : read.fail();
const readReportSheetItemFixedTokens = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    value: read.count(row.value),
    basis: readReportSheetItemFixedTokensBasis(row.basis),
  };

  return read.loose(row, out, strip, 2);
};
const readRefKind = (x: unknown) =>
  x === "skill" || x === "instructions" || x === "mcp" || x === "subagent" || x === "memory"
    ? x
    : read.fail();
export const readRef = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = { kind: readRefKind(row.kind), name: readReportSource(row.name) };

  return read.loose(row, out, strip, 2);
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
export const readChars = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = { listed: read.count(row.listed), body: read.count(row.body) };

  return read.loose(row, out, strip, 2);
};
const readLineExposure = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    sessions: read.count(row.sessions),
    share: readResolvedConfigRulesInvisibleSkillBareShare(row.share),
    bare: read.count(row.bare),
  };

  read.check(out, checks.exposure);
  return read.loose(row, out, strip, 3);
};
const readLineUse = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = { byModel: read.count(row.byModel), byUser: read.count(row.byUser) };
  let size = 2;
  if (row.lastUsed !== undefined) {
    out.lastUsed = read.day(row.lastUsed);
    size++;
  }

  return read.loose(row, out, strip, size);
};
const readLine = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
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
  read.check(out, checks.lineId);
  read.check(out, checks.lineDescription);
  return read.loose(row, out, strip, size);
};
const readReportSheetItem = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    harness: read.nonEmpty(row.harness),
    sessions: read.count(row.sessions),
    lines: read.array(row.lines, readLine, strip),
  };
  let size = 3;
  if (row.fixedTokens !== undefined) {
    out.fixedTokens = readReportSheetItemFixedTokens(row.fixedTokens, strip);
    size++;
  }
  if (row.contextWindow !== undefined) {
    out.contextWindow = readPositive(row.contextWindow);
    size++;
  }

  return read.loose(row, out, strip, size);
};
const readReportFindingsItemId = /* @__PURE__ */ read.pattern(helpers.FINDING_ID, 0);
const readReportFindingsItemLevel = (x: unknown) =>
  x === "cut" || x === "fix" || x === "info" ? x : read.fail();
const readReportFindingsItemWhereItem = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    machine: read.nonEmpty(row.machine),
    harness: read.nonEmpty(row.harness),
  };

  return read.loose(row, out, strip, 2);
};
export const readReportFindingsItemFrontmatterFilesItemStatus = (x: unknown) =>
  x === "lenient" || x === "invalid" ? x : read.fail();
const readReportFindingsItemFrontmatterFilesItem = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    harness: read.nonEmpty(row.harness),
    path: readInventoryPath(row.path),
    status: readReportFindingsItemFrontmatterFilesItemStatus(row.status),
  };
  let size = 3;
  if (row.machine !== undefined) {
    out.machine = read.nonEmpty(row.machine);
    size++;
  }

  return read.loose(row, out, strip, size);
};
const readReportFindingsItemEvidence = (x: unknown) => read.record(x, read.number);
const readReportFindingsItemFixesItemAction = (x: unknown) =>
  x === "remove" || x === "hide-from-model" || x === "shorten" || x === "dedupe" || x === "set"
    ? x
    : read.fail();
const readReportFindingsItemFixesItemSetValue = (x: unknown) =>
  typeof x === "string" || typeof x === "boolean" ? x : read.number(x);
const readReportFindingsItemFixesItemSet = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    key: read.nonEmpty(row.key),
    value: readReportFindingsItemFixesItemSetValue(row.value),
  };

  return read.loose(row, out, strip, 2);
};
const readReportFindingsItemFixesItem = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    action: readReportFindingsItemFixesItemAction(row.action),
    path: readInventoryPath(row.path),
  };
  let size = 2;
  if (row.machine !== undefined) {
    out.machine = read.nonEmpty(row.machine);
    size++;
  }
  if (row.harnesses !== undefined) {
    out.harnesses = read.array(row.harnesses, read.nonEmpty, strip);
    size++;
  }
  if (row.run !== undefined) {
    out.run = read.nonEmpty(row.run);
    size++;
  }
  if (row.managedBy !== undefined) {
    out.managedBy = readManagedBy(row.managedBy);
    size++;
  }
  if (row.pack !== undefined) {
    out.pack = readReportSource(row.pack);
    size++;
  }
  if (row.set !== undefined) {
    out.set = readReportFindingsItemFixesItemSet(row.set, strip);
    size++;
  }
  read.check(out, checks.fixAction);
  return read.loose(row, out, strip, size);
};
const readReportFindingsItem = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    id: readReportFindingsItemId(row.id),
    rule: readHarnessIdsItem(row.rule),
    level: readReportFindingsItemLevel(row.level),
    where: read.array(row.where, readReportFindingsItemWhereItem, strip),
    evidence: readReportFindingsItemEvidence(row.evidence),
    fixes: read.array(row.fixes, readReportFindingsItemFixesItem, strip),
  };
  let size = 6;
  if (row.item !== undefined) {
    out.item = readId(row.item);
    size++;
  }
  if (row.pack !== undefined) {
    out.pack = readReportSource(row.pack);
    size++;
  }
  if (row.via !== undefined) {
    out.via = read.nonEmpty(row.via);
    size++;
  }
  if (row.frontmatterFiles !== undefined) {
    out.frontmatterFiles = read.array(
      row.frontmatterFiles,
      readReportFindingsItemFrontmatterFilesItem,
      strip,
    );
    size++;
  }
  if (row.savesTokens !== undefined) {
    out.savesTokens = readReportSheetItemFixedTokens(row.savesTokens, strip);
    size++;
  }
  read.check(out, checks.findingId);
  return read.loose(row, out, strip, size);
};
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
const readReportSkippedItem = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    rule: readHarnessIdsItem(row.rule),
    harness: read.nonEmpty(row.harness),
    reason: readReportSkippedItemReason(row.reason),
  };
  let size = 3;
  if (row.missing !== undefined) {
    out.missing = read.array(row.missing, readReportSkippedItemMissingItem, strip);
    size++;
  }

  return read.loose(row, out, strip, size);
};
const readUsageSessionCellProject = /* @__PURE__ */ read.pattern(helpers.PROJECT, 0);
const readUsageSessionCellThread = (x: unknown) =>
  x === "main" || x === "subagent" ? x : read.fail();
const readUsageSessionCell = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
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
  read.check(out, checks.compacted);
  read.check(out, checks.sessionsSpoke);
  read.check(out, checks.sessionsYelled);
  read.check(out, checks.manualCompactions);
  return read.loose(row, out, strip, size);
};
const readUsageTokenCell = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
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
  read.check(out, checks.reasoning);
  read.check(out, checks.cacheWrites);
  read.check(out, checks.cacheRewrite);
  return read.loose(row, out, strip, size);
};
const readUsageTurnCellLonger = (value: unknown, strip: boolean) => {
  const out = read.array(value, read.count, strip);
  if (out.length !== 10) read.fail();
  read.check(out, checks.descending);
  return out;
};
const readUsageTurnCell = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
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
  read.check(out, checks.longer);
  read.check(out, checks.turnsSpoke);
  read.check(out, checks.turnsYelled);
  read.check(out, checks.shouted);
  read.check(out, checks.thanked);
  return read.loose(row, out, strip, size);
};
const readUsageHourCellHour = (x: unknown) =>
  typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= 23 ? x : read.fail();
const readUsageHourCell = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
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

  return read.loose(row, out, strip, size);
};
const readUsageToolCellTool = /* @__PURE__ */ read.pattern(helpers.TOOL, 0);
const readUsageToolCell = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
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

  return read.loose(row, out, strip, size);
};
const readUsageSkillCellItem = /* @__PURE__ */ read.pattern(helpers.SKILL_ID, 0);
const readUsageSkillCell = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    day: read.day(row.day),
    harness: read.nonEmpty(row.harness),
    via: read.nonEmpty(row.via),
    project: readUsageSessionCellProject(row.project),
    thread: readUsageSessionCellThread(row.thread),
    item: readUsageSkillCellItem(row.item),
    calls: read.count(row.calls),
  };

  return read.loose(row, out, strip, 7);
};
const readUsageLimitCellUsedPercent = (x: unknown) =>
  typeof x === "number" && x >= 0 ? x : read.fail();
const readUsageLimitCell = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    day: read.day(row.day),
    harness: read.nonEmpty(row.harness),
    windowMinutes: read.count(row.windowMinutes),
    reached: read.count(row.reached),
  };
  let size = 4;
  if (row.usedPercent !== undefined) {
    out.usedPercent = readUsageLimitCellUsedPercent(row.usedPercent);
    size++;
  }
  if (row.at !== undefined) {
    out.at = readUsageLimitCellUsedPercent(row.at);
    size++;
  }
  if (row.resetsAt !== undefined) {
    out.resetsAt = read.count(row.resetsAt);
    size++;
  }
  if (row.peakUsedPercent !== undefined) {
    out.peakUsedPercent = readUsageLimitCellUsedPercent(row.peakUsedPercent);
    size++;
  }

  return read.loose(row, out, strip, size);
};
const readUsageThreadCell = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    day: read.day(row.day),
    harness: read.nonEmpty(row.harness),
    via: read.nonEmpty(row.via),
    project: read.nonEmpty(row.project),
    id: read.nonEmpty(row.id),
    requests: read.count(row.requests),
    tokens: read.count(row.tokens),
  };

  return read.loose(row, out, strip, 7);
};
const readUsageTitle = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    harness: read.nonEmpty(row.harness),
    id: read.nonEmpty(row.id),
    title: read.nonEmpty(row.title),
  };

  return read.loose(row, out, strip, 3);
};
const readUsagePullCellProject = /* @__PURE__ */ read.pattern(
  /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9._-]+$/,
  0,
);
const readUsagePullCell = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    day: read.day(row.day),
    harness: read.nonEmpty(row.harness),
    via: read.nonEmpty(row.via),
    project: readUsagePullCellProject(row.project),
    model: read.nonEmpty(row.model),
    pulls: read.count(row.pulls),
    merged: read.count(row.merged),
    closed: read.count(row.closed),
    open: read.count(row.open),
    stale: read.count(row.stale),
    mergeSeconds: read.count(row.mergeSeconds),
    mergedIn1h: read.count(row.mergedIn1h),
    mergedIn1d: read.count(row.mergedIn1d),
    checked: read.count(row.checked),
    checkedMerged: read.count(row.checkedMerged),
    commits: read.count(row.commits),
    commitsAfterOpen: read.count(row.commitsAfterOpen),
    oneShot: read.count(row.oneShot),
  };

  return read.loose(row, out, strip, 18);
};
const readUsageActivityCellRunsItem = (x: unknown) =>
  typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= 8640000000000 ? x : read.fail();
const readUsageActivityCellRuns = (value: unknown, strip: boolean) => {
  const out = read.array(value, readUsageActivityCellRunsItem, strip);
  read.check(out, checks.wholeRuns);
  return out;
};
const readUsageActivityCell = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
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

  return read.loose(row, out, strip, size);
};
const readUsageAgent = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    harness: read.nonEmpty(row.harness),
    id: read.nonEmpty(row.id),
    agent: read.nonEmpty(row.agent),
    type: read.nonEmpty(row.type),
  };

  return read.loose(row, out, strip, 4);
};
const readUsageAgentNode = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    harness: read.nonEmpty(row.harness),
    id: read.nonEmpty(row.id),
    agent: read.nonEmpty(row.agent),
  };
  let size = 3;
  if (row.parent !== undefined) {
    out.parent = read.nonEmpty(row.parent);
    size++;
  }

  return read.loose(row, out, strip, size);
};
const readUsageSubagentCell = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    day: read.day(row.day),
    harness: read.nonEmpty(row.harness),
    via: read.nonEmpty(row.via),
    type: read.nonEmpty(row.type),
    model: read.nonEmpty(row.model),
    requests: read.count(row.requests),
    context: read.count(row.context),
  };

  return read.loose(row, out, strip, 7);
};
const readUsageWakeCell = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    day: read.day(row.day),
    harness: read.nonEmpty(row.harness),
    via: read.nonEmpty(row.via),
    id: read.nonEmpty(row.id),
    kind: read.nonEmpty(row.kind),
    wakes: read.count(row.wakes),
  };

  return read.loose(row, out, strip, 6);
};
const readUsagePullSpendCell = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    day: read.day(row.day),
    harness: read.nonEmpty(row.harness),
    via: read.nonEmpty(row.via),
    pulls: read.count(row.pulls),
    joined: read.count(row.joined),
    tokens: read.count(row.tokens),
  };

  return read.loose(row, out, strip, 6);
};
export const readUsage = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    sessions: read.array(row.sessions, readUsageSessionCell, strip),
    tokens: read.array(row.tokens, readUsageTokenCell, strip),
  };
  let size = 2;
  if (row.turns !== undefined) {
    out.turns = read.array(row.turns, readUsageTurnCell, strip);
    size++;
  }
  if (row.hours !== undefined) {
    out.hours = read.array(row.hours, readUsageHourCell, strip);
    size++;
  }
  if (row.tools !== undefined) {
    out.tools = read.array(row.tools, readUsageToolCell, strip);
    size++;
  }
  if (row.skills !== undefined) {
    out.skills = read.array(row.skills, readUsageSkillCell, strip);
    size++;
  }
  if (row.limits !== undefined) {
    out.limits = read.array(row.limits, readUsageLimitCell, strip);
    size++;
  }
  if (row.threads !== undefined) {
    out.threads = read.array(row.threads, readUsageThreadCell, strip);
    size++;
  }
  if (row.titles !== undefined) {
    out.titles = read.array(row.titles, readUsageTitle, strip);
    size++;
  }
  if (row.pulls !== undefined) {
    out.pulls = read.array(row.pulls, readUsagePullCell, strip);
    size++;
  }
  if (row.activity !== undefined) {
    out.activity = read.array(row.activity, readUsageActivityCell, strip);
    size++;
  }
  if (row.agents !== undefined) {
    out.agents = read.array(row.agents, readUsageAgent, strip);
    size++;
  }
  if (row.agentTree !== undefined) {
    out.agentTree = read.array(row.agentTree, readUsageAgentNode, strip);
    size++;
  }
  if (row.subagents !== undefined) {
    out.subagents = read.array(row.subagents, readUsageSubagentCell, strip);
    size++;
  }
  if (row.wakes !== undefined) {
    out.wakes = read.array(row.wakes, readUsageWakeCell, strip);
    size++;
  }
  if (row.pullSpend !== undefined) {
    out.pullSpend = read.array(row.pullSpend, readUsagePullSpendCell, strip);
    size++;
  }

  return read.loose(row, out, strip, size);
};
export const readReport = (value: unknown, strip: boolean) => {
  const row = read.object(value);
  const out: read.Row = {
    schema: readVersion(row.schema),
    tool: read.nonEmpty(row.tool),
    generatedAt: readTimestamp(row.generatedAt),
    mode: readReportMode(row.mode),
    machines: read.array(row.machines, readReportMachinesItem, strip),
    window: readWindow(row.window),
    config: readResolvedConfig(row.config, strip),
    coverage: read.array(row.coverage, readCoverage, strip),
    sheet: read.array(row.sheet, readReportSheetItem, strip),
    findings: read.array(row.findings, readReportFindingsItem, strip),
    skipped: read.array(row.skipped, readReportSkippedItem, strip),
  };
  let size = 11;
  if (row.source !== undefined) {
    out.source = readReportSource(row.source);
    size++;
  }
  if (row.usage !== undefined) {
    out.usage = readUsage(row.usage, strip);
    size++;
  }
  read.check(out, checks.packMachines);
  read.check(out, checks.packCoverage);
  read.check(out, checks.packLines);
  read.check(out, checks.packFindings);
  read.check(out, checks.packFixes);
  read.check(out, checks.machineFixes);
  return read.loose(row, out, strip, size);
};
