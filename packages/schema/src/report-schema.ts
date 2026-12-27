import * as v from "valibot";
import * as checks from "./checks.ts";
import {
  ENTRYPOINT,
  FINDING_ID,
  ITEM_ID,
  SETTINGS_PATH,
  SKILL_ID,
  isCalendarDay,
  KINDS,
  KNOB,
  NOT_HOME,
  NOT_HOME_PATH,
  PROJECT,
  REPO_KEY,
  RULE_SLUG,
  RULES,
  SIGNALS,
  STORE,
  TOOL,
  TURN_LENGTH_SECONDS,
} from "./helpers.ts";
import type {
  Backfill,
  Coverage,
  Line,
  Report,
  ResolvedConfig,
  RuleId,
  Settings,
  Usage,
  UsageActivityCell,
  UsageAgent,
  UsageAgentNode,
  UsageHourCell,
  UsageLimitCell,
  UsagePullCell,
  UsagePullSpendCell,
  UsageSessionCell,
  UsageSkillCell,
  UsageSubagentCell,
  UsageThreadCell,
  UsageTitle,
  UsageTokenCell,
  UsageToolCell,
  UsageTurnCell,
  UsageWakeCell,
} from "./types.ts";

// Infer the loose object's full output from the pipe, including its unknown keys.
export const check = <T>(predicate: (value: NoInfer<T>) => boolean, message: string) =>
  v.check<T, string>(predicate, message);

/** Defers constructing a Valibot schema until a caller inspects or executes it. */
export const lazySchema = <T>(
  build: () => v.GenericSchema<unknown, T>,
): v.GenericSchema<unknown, T> => {
  let cached: v.GenericSchema<unknown, T> | undefined;
  const get = (): v.GenericSchema<unknown, T> => (cached ??= build());
  // SAFETY: every Proxy trap forwards to the lazily constructed Valibot schema of type GenericSchema<unknown, T>.
  return new Proxy({} as v.GenericSchema<unknown, T>, {
    get(_, prop) {
      const target = get();
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
    has(_, prop) {
      return Reflect.has(get(), prop);
    },
    ownKeys() {
      return Reflect.ownKeys(get());
    },
    getOwnPropertyDescriptor(_, prop) {
      const desc = Reflect.getOwnPropertyDescriptor(get(), prop);
      return desc ? { ...desc, configurable: true } : undefined;
    },
    getPrototypeOf() {
      return Reflect.getPrototypeOf(get());
    },
  });
};

const buildReportPartsInternal = () => {
  const count = v.pipe(v.number(), v.integer(), v.minValue(0));
  const positive = v.pipe(v.number(), v.integer(), v.minValue(1));
  const nonEmpty = v.pipe(v.string(), v.minLength(1));
  const strings = v.array(v.string());

  const DaySchema = v.pipe(
    v.string(),
    v.isoDate("must be a day written YYYY-MM-DD"),
    v.check(isCalendarDay, "must be a real calendar day"),
  );

  const timestamp = v.pipe(
    v.string(),
    v.isoTimestamp("must be an ISO 8601 timestamp"),
    check(checks.timestampDay, "must be a real calendar day"),
  );

  const windowSchema = v.pipe(
    v.strictTuple([DaySchema, DaySchema]),
    check(checks.windowOrder, "the first day must not be after the last"),
  );

  const relativePath = v.pipe(
    v.string(),
    v.minLength(1),
    v.regex(NOT_HOME, "must be relative to the home directory (~/...), not an absolute home path"),
  );
  const inventoryPath = v.pipe(
    v.string(),
    v.minLength(1),
    v.regex(
      NOT_HOME_PATH,
      "must be relative to the home directory (~/...), not an absolute home path",
    ),
  );
  const ruleId = v.pipe(
    v.string(),
    v.regex(
      new RegExp(`^${RULE_SLUG}$`),
      "must be a rule id: lowercase letters, digits and hyphens",
    ),
  );
  const name = v.pipe(
    v.string(),
    v.minLength(1),
    v.regex(NOT_HOME, "must not be an absolute home path"),
  );

  const version = v.literal(1, (issue) =>
    typeof issue.input === "number" && issue.input > 1
      ? `was written by a newer loadsheet (schema ${issue.input}); update loadsheet to read it`
      : `must be 1, got ${issue.received}`,
  );

  const SignalSchema = v.picklist(SIGNALS);
  const GradeSchema = v.picklist(["exact", "inferred", "none"]);
  const KindSchema = v.picklist(KINDS);
  const ScopeSchema = v.picklist(["user", "project", "plugin"]);
  const ManagedBySchema = v.picklist(["fleetrc", "skills", "plugin", "hand"]);
  const LevelSchema = v.picklist(["cut", "fix", "info"]);

  const IdSchema = v.pipe(
    v.string(),
    v.regex(
      ITEM_ID,
      "must be kind:name, where kind is skill, instructions, mcp or subagent and name is not an absolute home path",
    ),
  );

  const entrypoints = v.array(
    v.pipe(
      v.string(),
      v.regex(ENTRYPOINT, "must be an entrypoint name: no slashes, quotes or markup"),
    ),
  );
  const harnessIds = v.array(
    v.pipe(
      v.string(),
      v.regex(/^[a-z][a-z0-9-]*$/, "must be a harness id: lowercase letters, digits and hyphens"),
    ),
  );

  const RefSchema = v.looseObject({
    kind: KindSchema,
    name,
  });

  const TokensSchema = v.looseObject({
    value: count,
    basis: v.picklist(["measured", "estimated"]),
  });

  const CharsSchema = v.looseObject({
    listed: count,
    body: count,
  });

  const TtlSchema = v.picklist(["5m", "1h"]);

  const SettingsSchema = v.looseObject({
    settingsPath: v.optional(
      v.pipe(v.string(), v.regex(SETTINGS_PATH, "must be a home-relative settings file")),
    ),
    cacheTtl: v.optional(TtlSchema),
    cacheTtlFrom: v.optional(
      v.pipe(
        v.string(),
        v.regex(KNOB, "must name a setting or variable, such as settings.promptCacheTtl"),
      ),
    ),
    subagentCacheTtl: v.optional(TtlSchema),
    caching: v.optional(v.picklist(["on", "off"])),
    cachingFrom: v.optional(
      v.pipe(
        v.string(),
        v.regex(KNOB, "must name a setting or variable, such as env.DISABLE_PROMPT_CACHING"),
      ),
    ),
    retentionDays: v.optional(count),
    docMaxBytes: v.optional(count),
    autoCompact: v.optional(v.boolean()),
    autoCompactWindow: v.optional(count),
    skillOverrides: v.optional(v.array(nonEmpty)),
  });

  const StoreNameSchema = v.pipe(
    v.string(),
    v.regex(STORE, "must be a store name: lowercase letters, digits, dots and hyphens"),
  );

  const BackfillSchema = v.pipe(
    v.looseObject({
      store: StoreNameSchema,
      firstDay: DaySchema,
      lastDay: DaySchema,
      sessions: count,
    }),
    check(checks.backfillOrder, "the first day must not be after the last"),
  );

  const CoverageSchema = v.looseObject({
    machine: nonEmpty,
    harness: nonEmpty,
    installed: v.boolean(),
    sessions: count,
    versions: strings,
    firstDay: v.optional(DaySchema),
    lastDay: v.optional(DaySchema),
    signals: v.looseObject({
      listing: GradeSchema,
      modelUse: GradeSchema,
      userUse: GradeSchema,
      instructions: GradeSchema,
      mcp: GradeSchema,
      tokens: GradeSchema,
      usage: GradeSchema,
      cacheTtl: GradeSchema,
      turns: GradeSchema,
      hours: GradeSchema,
      tools: GradeSchema,
      limits: GradeSchema,
    }),
    contextWindow: v.optional(positive),
    settings: v.optional(SettingsSchema),
    unread: v.optional(v.array(StoreNameSchema)),
    backfill: v.optional(v.array(BackfillSchema)),
  });

  const ThreadSchema = v.picklist(["main", "subagent"] as const);

  const project = v.pipe(
    v.string(),
    v.regex(
      PROJECT,
      "must be owner/repo, ~/..., unknown, or an absolute path that is not an absolute home path",
    ),
  );

  const UsageSessionCellSchema = v.pipe(
    v.looseObject({
      day: DaySchema,
      harness: nonEmpty,
      via: nonEmpty,
      project,
      thread: ThreadSchema,
      sessions: count,
      compacted: count,
      compactions: count,
      manualCompactions: count,
      spoke: v.optional(count),
      yelled: v.optional(count),
    }),
    check(checks.compacted, "compacted must not exceed compactions"),
    check(checks.sessionsSpoke, "spoke must not exceed sessions"),
    check(checks.sessionsYelled, "yelled must not exceed spoke"),
    check(checks.manualCompactions, "manualCompactions must not exceed compactions"),
  );

  const UsageTokenCellSchema = v.pipe(
    v.looseObject({
      day: DaySchema,
      harness: nonEmpty,
      via: nonEmpty,
      project,
      thread: ThreadSchema,
      model: name,
      requests: count,
      input: count,
      output: count,
      reasoning: count,
      cacheRead: count,
      cacheWrite: count,
      cacheWrite5m: count,
      cacheWrite1h: count,
      cacheRewrite: count,
      unsplit: v.optional(count),
      activeSeconds: v.optional(count),
    }),
    check(checks.reasoning, "reasoning must not exceed output"),
    check(checks.cacheWrites, "cacheWrite5m and cacheWrite1h must not exceed cacheWrite"),
    check(checks.cacheRewrite, "cacheRewrite must not exceed cacheWrite"),
  );

  const UsageTurnCellSchema = v.pipe(
    v.looseObject({
      day: DaySchema,
      harness: nonEmpty,
      via: nonEmpty,
      project,
      thread: ThreadSchema,
      turns: count,
      interrupted: count,
      timed: count,
      durationMs: count,
      toolCalls: count,
      withSubagents: count,
      longer: v.optional(
        v.pipe(
          v.array(count),
          v.length(TURN_LENGTH_SECONDS.length, `must have ${TURN_LENGTH_SECONDS.length} entries`),
          check(checks.descending, "must never rise"),
        ),
      ),
      spoke: v.optional(count),
      yelled: v.optional(count),
      shouted: v.optional(count),
      swore: v.optional(count),
      thanked: v.optional(count),
    }),
    check(checks.longer, "longer[0] must not exceed timed"),
    check(checks.turnsSpoke, "spoke must not exceed turns"),
    check(checks.turnsYelled, "yelled must not exceed spoke"),
    check(checks.shouted, "shouted and swore must not exceed yelled"),
    check(checks.thanked, "thanked must not exceed turns"),
  );

  const UsageHourCellSchema = v.looseObject({
    day: DaySchema,
    hour: v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(23)),
    harness: nonEmpty,
    thread: ThreadSchema,
    requests: count,
    turns: count,
    activeSeconds: v.optional(count),
  });

  const UsageToolCellSchema = v.looseObject({
    day: DaySchema,
    harness: nonEmpty,
    thread: ThreadSchema,
    tool: v.pipe(
      v.string(),
      v.regex(TOOL, "must be 1 to 64 letters, digits, `_`, `.`, `:` or `-`"),
    ),
    calls: count,
    unattributedMcp: v.optional(count),
  });

  const UsageSkillCellSchema = v.looseObject({
    day: DaySchema,
    harness: nonEmpty,
    via: nonEmpty,
    project,
    thread: ThreadSchema,
    item: v.pipe(
      v.string(),
      v.regex(SKILL_ID, "must be skill:name, where name is not an absolute home path"),
    ),
    calls: count,
  });

  const gauge = v.optional(v.pipe(v.number(), v.minValue(0)));
  const epoch = v.optional(count);

  const UsageLimitCellSchema = v.looseObject({
    day: DaySchema,
    harness: nonEmpty,
    windowMinutes: count,
    usedPercent: gauge,
    at: gauge,
    resetsAt: epoch,
    peakUsedPercent: gauge,
    reached: count,
  });

  const UsageThreadCellSchema = v.looseObject({
    day: DaySchema,
    harness: nonEmpty,
    via: nonEmpty,
    project: nonEmpty,
    id: nonEmpty,
    requests: count,
    tokens: count,
  });

  const UsageTitleSchema = v.looseObject({
    harness: nonEmpty,
    id: nonEmpty,
    title: nonEmpty,
  });

  const UsagePullCellSchema = v.looseObject({
    day: DaySchema,
    harness: nonEmpty,
    via: nonEmpty,
    project: v.pipe(v.string(), v.regex(new RegExp(`^${REPO_KEY}$`), "must be owner/repo")),
    model: nonEmpty,
    pulls: count,
    merged: count,
    closed: count,
    open: count,
    stale: count,
    mergeSeconds: count,
    mergedIn1h: count,
    mergedIn1d: count,
    checked: count,
    checkedMerged: count,
    commits: count,
    commitsAfterOpen: count,
    oneShot: count,
  });

  const UsageActivityCellSchema = v.looseObject({
    harness: nonEmpty,
    id: nonEmpty,
    via: nonEmpty,
    agent: v.optional(nonEmpty),
    project: nonEmpty,
    model: nonEmpty,
    runs: v.pipe(
      // At most the last second a JavaScript Date can hold, so every time is a valid one.
      v.array(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(8_640_000_000_000))),
      check(checks.wholeRuns, "must hold whole runs of three numbers"),
    ),
  });

  const agentIdentity = {
    harness: nonEmpty,
    id: nonEmpty,
    agent: nonEmpty,
  };

  const UsageAgentSchema = v.looseObject({ ...agentIdentity, type: nonEmpty });

  const UsageAgentNodeSchema = v.looseObject({
    ...agentIdentity,
    parent: v.optional(nonEmpty),
  });

  const UsageSubagentCellSchema = v.looseObject({
    day: DaySchema,
    harness: nonEmpty,
    via: nonEmpty,
    type: nonEmpty,
    model: nonEmpty,
    requests: count,
    context: count,
  });

  const UsageWakeCellSchema = v.looseObject({
    day: DaySchema,
    harness: nonEmpty,
    via: nonEmpty,
    id: nonEmpty,
    kind: nonEmpty,
    wakes: count,
  });

  const UsagePullSpendCellSchema = v.looseObject({
    day: DaySchema,
    harness: nonEmpty,
    via: nonEmpty,
    pulls: count,
    joined: count,
    tokens: count,
  });

  const UsageSchema = v.looseObject({
    sessions: v.array(UsageSessionCellSchema),
    tokens: v.array(UsageTokenCellSchema),
    turns: v.optional(v.array(UsageTurnCellSchema)),
    hours: v.optional(v.array(UsageHourCellSchema)),
    tools: v.optional(v.array(UsageToolCellSchema)),
    skills: v.optional(v.array(UsageSkillCellSchema)),
    limits: v.optional(v.array(UsageLimitCellSchema)),
    threads: v.optional(v.array(UsageThreadCellSchema)),
    titles: v.optional(v.array(UsageTitleSchema)),
    pulls: v.optional(v.array(UsagePullCellSchema)),
    activity: v.optional(v.array(UsageActivityCellSchema)),
    agents: v.optional(v.array(UsageAgentSchema)),
    agentTree: v.optional(v.array(UsageAgentNodeSchema)),
    subagents: v.optional(v.array(UsageSubagentCellSchema)),
    wakes: v.optional(v.array(UsageWakeCellSchema)),
    pullSpend: v.optional(v.array(UsagePullSpendCellSchema)),
  });

  // Rule thresholds. Each rule's entries build both its strict, partial Config form and its
  // complete ResolvedConfig form, so the two cannot list different options.
  const ruleEntries = {
    "invisible-skill": {
      minSessions: count,
      bareShare: v.pipe(v.number(), v.minValue(0), v.maxValue(1)),
    },
    "dead-skill": {
      minSessions: count,
      minDays: count,
    },
    "manual-only": { minUserUses: count },
    "expensive-description": { maxChars: count },
    "dead-pack": { minSkills: count },
    duplicate: {},
    "heavy-instructions": { maxChars: count },
    "dated-prompt": { minPressure: count },
    "missing-reference": {},
    "idle-mcp": { minSessions: count },
    "harness-mismatch": { minSessions: count },
    drift: {},
    "short-history": { minDays: count },
    "cache-ttl": {},
    "cache-off": {},
    "heavy-memory": {
      maxLines: count,
      maxChars: count,
    },
    "stale-memory": { minFiles: count },
    "heavy-skill": {
      maxChars: count,
      minLoads: count,
    },
    "oversized-subagent": {
      maxContext: count,
      minRequests: count,
    },
    "pull-waiting": {
      maxWakes: count,
      minThreads: count,
    },
    "unparsed-frontmatter": {},
    "dead-override": {},
  } as const satisfies Record<RuleId, v.ObjectEntries>;

  const resolvedRule = <E extends v.ObjectEntries>(entries: E) =>
    v.looseObject({ enabled: v.boolean(), ...entries });

  // fromEntries loses the association between each rule id and its own settings.
  const resolvedRules = Object.fromEntries(
    RULES.map((rule) => [rule, resolvedRule(ruleEntries[rule])]),
  ) as { [R in RuleId]: ReturnType<typeof resolvedRule<(typeof ruleEntries)[R]>> };

  const ResolvedConfigSchema = v.looseObject({
    window: positive,
    usageWindow: v.optional(positive),
    harnesses: v.optional(harnessIds),
    via: v.looseObject({
      include: entrypoints,
      exclude: entrypoints,
    }),
    ignore: v.array(IdSchema),
    rules: v.looseObject(resolvedRules),
  });

  const LineSchema = v.pipe(
    v.looseObject({
      item: IdSchema,
      ref: RefSchema,
      scope: v.optional(ScopeSchema),
      pack: v.optional(name),
      managedBy: v.optional(ManagedBySchema),
      machines: strings,
      listings: v.optional(
        v.array(
          v.object({
            machine: name,
            scope: ScopeSchema,
            path: inventoryPath,
            listed: count,
            pack: v.optional(name),
          }),
        ),
      ),
      path: v.optional(inventoryPath),
      chars: CharsSchema,
      tokens: TokensSchema,
      exposure: v.pipe(
        v.looseObject({
          sessions: count,
          share: v.pipe(v.number(), v.minValue(0), v.maxValue(1)),
          bare: count,
        }),
        check(checks.exposure, "bare must not exceed sessions"),
      ),
      use: v.looseObject({
        byModel: count,
        byUser: count,
        lastUsed: v.optional(DaySchema),
      }),
      description: v.optional(v.string()),
    }),
    check(checks.lineId, "item must be ref.kind:ref.name"),
    check(checks.lineDescription, "only a skill or subagent line carries a description"),
  );

  const SheetSchema = v.looseObject({
    harness: nonEmpty,
    sessions: count,
    fixedTokens: v.optional(TokensSchema),
    contextWindow: v.optional(positive),
    lines: v.array(LineSchema),
  });

  const FixSchema = v.pipe(
    v.looseObject({
      machine: v.optional(nonEmpty),
      harnesses: v.optional(v.array(nonEmpty)),
      action: v.picklist(["remove", "hide-from-model", "shorten", "dedupe", "set"]),
      path: inventoryPath,
      run: v.optional(nonEmpty),
      managedBy: v.optional(ManagedBySchema),
      pack: v.optional(name),
      set: v.optional(
        v.looseObject({
          key: nonEmpty,
          value: v.union([v.string(), v.number(), v.boolean()]),
        }),
      ),
    }),
    check(checks.fixAction, "set and hide-from-model need set or run"),
  );

  const FindingSchema = v.pipe(
    v.looseObject({
      id: v.pipe(
        v.string(),
        v.regex(FINDING_ID, "must be rule:target, where the target is not an absolute home path"),
      ),
      rule: ruleId,
      level: LevelSchema,
      item: v.optional(IdSchema),
      pack: v.optional(name),
      via: v.optional(nonEmpty),
      where: v.array(
        v.looseObject({
          machine: nonEmpty,
          harness: nonEmpty,
        }),
      ),
      frontmatterFiles: v.optional(
        v.array(
          v.looseObject({
            machine: v.optional(nonEmpty),
            harness: nonEmpty,
            path: inventoryPath,
            status: v.picklist(["lenient", "invalid"]),
          }),
        ),
      ),
      evidence: v.record(v.string(), v.number()),
      savesTokens: v.optional(TokensSchema),
      fixes: v.array(FixSchema),
    }),
    check(checks.findingId, "id must start with rule:"),
  );

  const SkippedSchema = v.looseObject({
    rule: ruleId,
    harness: nonEmpty,
    reason: v.picklist(["missing-signal", "not-enough-data"]),
    missing: v.optional(v.array(SignalSchema)),
  });

  const reportSchema = v.pipe(
    v.looseObject({
      schema: version,
      tool: nonEmpty,
      generatedAt: timestamp,
      mode: v.picklist(["local", "fleet", "pack"]),
      source: v.optional(relativePath),
      machines: v.array(
        v.looseObject({
          name: nonEmpty,
          reachable: v.boolean(),
          scannedAt: v.optional(timestamp),
          error: v.optional(v.string()),
        }),
      ),
      window: windowSchema,
      config: ResolvedConfigSchema,
      coverage: v.array(CoverageSchema),
      sheet: v.array(SheetSchema),
      findings: v.array(FindingSchema),
      skipped: v.array(SkippedSchema),
      usage: v.optional(UsageSchema),
    }),
    v.forward(check(checks.packMachines, "a pack report does not name machines"), ["machines"]),
    v.forward(check(checks.packCoverage, "a pack report does not carry machine coverage"), [
      "coverage",
    ]),
    v.forward(check(checks.packLines, "a pack line does not name machines"), ["sheet"]),
    v.forward(check(checks.packFindings, "a pack finding does not name machines in where"), [
      "findings",
    ]),
    v.forward(check(checks.packFixes, "a pack fix does not name a machine"), ["findings"]),
    v.forward(check(checks.machineFixes, "outside pack mode every fix names its machine"), [
      "findings",
    ]),
  );

  return {
    count,
    positive,
    nonEmpty,
    strings,
    DaySchema,
    timestamp,
    windowSchema,
    inventoryPath,
    name,
    version,
    ScopeSchema,
    ManagedBySchema,
    IdSchema,
    entrypoints,
    harnessIds,
    RefSchema,
    CharsSchema,
    BackfillSchema,
    SettingsSchema,
    CoverageSchema,
    UsageSessionCellSchema,
    UsageTokenCellSchema,
    UsageTurnCellSchema,
    UsageHourCellSchema,
    UsageToolCellSchema,
    UsageSkillCellSchema,
    UsageLimitCellSchema,
    UsageThreadCellSchema,
    UsageTitleSchema,
    UsagePullCellSchema,
    UsageActivityCellSchema,
    UsageAgentSchema,
    UsageAgentNodeSchema,
    UsageSubagentCellSchema,
    UsageWakeCellSchema,
    UsagePullSpendCellSchema,
    UsageSchema,
    ruleEntries,
    ResolvedConfigSchema,
    LineSchema,
    reportSchema,
  };
};

// Compile-time checks that each schema's output is exactly its type. Loose objects add a
// `[key: string]: unknown` index signature to the output; Strip removes it (and only it) first.
type Strip<T> = T extends readonly unknown[]
  ? { [K in keyof T]: Strip<T[K]> }
  : T extends object
    ? { [K in keyof T as string extends K ? (unknown extends T[K] ? never : K) : K]: Strip<T[K]> }
    : T;
type Same<A, B> =
  (<G>() => G extends Strip<A> ? 1 : 2) extends <G>() => G extends Strip<B> ? 1 : 2 ? true : false;
type Assert<T extends true> = T;
type Parts = ReturnType<typeof buildReportPartsInternal>;

type ReportSchemasMatchTypes = [
  Assert<Same<v.InferOutput<Parts["CoverageSchema"]>, Coverage>>,
  Assert<Same<v.InferOutput<Parts["BackfillSchema"]>, Backfill>>,
  Assert<Same<v.InferOutput<Parts["SettingsSchema"]>, Settings>>,
  Assert<Same<v.InferOutput<Parts["UsageSchema"]>, Usage>>,
  Assert<Same<v.InferOutput<Parts["UsageSessionCellSchema"]>, UsageSessionCell>>,
  Assert<Same<v.InferOutput<Parts["UsageTokenCellSchema"]>, UsageTokenCell>>,
  Assert<Same<v.InferOutput<Parts["UsageTurnCellSchema"]>, UsageTurnCell>>,
  Assert<Same<v.InferOutput<Parts["UsageHourCellSchema"]>, UsageHourCell>>,
  Assert<Same<v.InferOutput<Parts["UsageToolCellSchema"]>, UsageToolCell>>,
  Assert<Same<v.InferOutput<Parts["UsageSkillCellSchema"]>, UsageSkillCell>>,
  Assert<Same<v.InferOutput<Parts["UsageLimitCellSchema"]>, UsageLimitCell>>,
  Assert<Same<v.InferOutput<Parts["UsageThreadCellSchema"]>, UsageThreadCell>>,
  Assert<Same<v.InferOutput<Parts["UsageTitleSchema"]>, UsageTitle>>,
  Assert<Same<v.InferOutput<Parts["UsagePullCellSchema"]>, UsagePullCell>>,
  Assert<Same<v.InferOutput<Parts["UsageActivityCellSchema"]>, UsageActivityCell>>,
  Assert<Same<v.InferOutput<Parts["UsageAgentSchema"]>, UsageAgent>>,
  Assert<Same<v.InferOutput<Parts["UsageAgentNodeSchema"]>, UsageAgentNode>>,
  Assert<Same<v.InferOutput<Parts["UsageSubagentCellSchema"]>, UsageSubagentCell>>,
  Assert<Same<v.InferOutput<Parts["UsageWakeCellSchema"]>, UsageWakeCell>>,
  Assert<Same<v.InferOutput<Parts["UsagePullSpendCellSchema"]>, UsagePullSpendCell>>,
  Assert<Same<v.InferOutput<Parts["LineSchema"]>, Line>>,
  Assert<Same<v.InferOutput<Parts["ResolvedConfigSchema"]>, ResolvedConfig>>,
  Assert<Same<v.InferOutput<Parts["reportSchema"]>, Report>>,
];
type _KeepReportSchemaAssertions = ReportSchemasMatchTypes;

let cachedParts: Parts | undefined;

export const getReportParts = (): Parts => (cachedParts ??= buildReportPartsInternal());

export const getReportSchema = (): v.GenericSchema<unknown, Report> =>
  getReportParts().reportSchema;
