import type { Day, Report, Sheet, UsageSessionCell, UsageTokenCell } from "@loadsheet/schema";
import { daysBetween } from "../common.ts";
import {
  concerns,
  fixesFor,
  SETTINGS,
  survivingDescriptions,
  tally,
  unionSavings,
} from "../summary/savings.ts";
import { NO_REPOSITORY } from "../usage-view.ts";
import type {
  PriceTable,
  WrappedData,
  WrappedDay,
  WrappedDayMix,
  WrappedDerived,
  WrappedDerivedHarness,
  WrappedDoctor,
  WrappedDoctorHarness,
  WrappedHarness,
  WrappedModel,
  WrappedOptions,
  WrappedProject,
  WrappedSaving,
  WrappedSkill,
  WrappedTokens,
  WrappedWindow,
} from "./types.ts";
import {
  add,
  agentTimeOf,
  CAVEATS,
  cellUsd,
  groupBy,
  limitsOf,
  modelKey,
  pct,
  priceOf,
  PRICES,
  rhythmOf,
  round,
  share,
  sumTokens,
  togetherOf,
  toneOf,
  totalOf,
  turnLengthsOf,
} from "./usage.ts";

// wrappedData: the Report's usage, sheets and findings summed into totals, dollars at list prices,
// days, projects, models, harnesses, skills and the fixes. Counters and names only, never
// transcript text.

const PROJECTS = 36;
const TOP = 5;
const BASE = 200_000;

/** A usage project as Wrapped names it: the repository, else `no repository`. */
const projectOf = (project: string) =>
  project.split("/").length === 2 &&
  project !== "unknown" &&
  !project.startsWith("~") &&
  !project.startsWith("/")
    ? project
    : NO_REPOSITORY;

const median = (values: number[]) => {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
};

const saving = (found: { items: number; tokensPerChat: number }): WrappedSaving => ({
  ...found,
  pct200k: pct(found.tokensPerChat, BASE),
});

/** What every part of wrappedData reads. */
interface WrappedState {
  report: Report;
  options: WrappedOptions;
  tokenCells: UsageTokenCell[];
  sessionCells: UsageSessionCell[];
  prices: PriceTable;
  /** Every harness with usage, sorted. */
  harnessIds: string[];
  /** The sheets of harnesses with any session. */
  live: Sheet[];
  /** The token counters summed over every cell. */
  sum: WrappedTokens;
}

const sessionsOf = (cells: UsageSessionCell[], thread: "main" | "subagent") =>
  cells.filter((c) => c.thread === thread).reduce((a, c) => a + c.sessions, 0);

const windowOf = ({
  report,
  tokenCells,
  sessionCells,
  harnessIds,
}: WrappedState): WrappedWindow => {
  // a day counts once a harness used tokens, started a session or started a turn: a turn cancelled
  // before its first token still shows the day was worked. Turns count only for a harness with a row.
  const used = [
    ...tokenCells,
    ...sessionCells,
    ...(report.usage?.turns ?? []).filter((c) => c.turns > 0 && harnessIds.includes(c.harness)),
  ];
  const allDays = used.map((c) => c.day).sort();
  const perHarness: WrappedWindow["perHarness"] = {};
  for (const harness of harnessIds) {
    perHarness[harness] = [
      ...new Set(used.filter((c) => c.harness === harness).map((c) => c.day)),
    ].sort();
  }
  return {
    report: report.window,
    perHarness,
    firstDay: allDays[0]!,
    lastDay: allDays.at(-1)!,
    days: daysBetween(allDays[0]!, allDays.at(-1)!),
    activeDays: new Set(allDays).size,
    requestedDays: report.config.window,
    ...(report.config.usageWindow === undefined ? {} : { usageDays: report.config.usageWindow }),
  };
};

const totalsOf = ({ sessionCells, sum }: WrappedState): WrappedData["totals"] => {
  const main = sessionsOf(sessionCells, "main");
  const subagent = sessionsOf(sessionCells, "subagent");
  return {
    ...sum,
    sessions: { main, subagent, all: main + subagent },
    compactions: sessionCells.reduce((a, c) => a + c.compactions, 0),
    manualCompactions: sessionCells.reduce((a, c) => a + c.manualCompactions, 0),
    sessionsCompacted: sessionCells
      .filter((c) => c.thread === "main")
      .reduce((a, c) => a + c.compacted, 0),
  };
};

/** Each model's tokens and dollars, the most tokens first, and the dollars of them all. */
const modelsOf = ({ tokenCells, prices, sum }: WrappedState) => {
  const models: WrappedModel[] = [];
  const unpricedModels: string[] = [];
  let usd = 0;
  let unpricedTokens = 0;
  for (const [model, cells] of groupBy(tokenCells, (c) => modelKey(c.model))) {
    const own = sumTokens(cells);
    let spend: number | undefined;
    for (const cell of cells) {
      const cost = cellUsd(cell, prices);
      if (cost === undefined) {
        unpricedTokens += totalOf(cell);
      } else {
        spend = (spend ?? 0) + cost;
        unpricedTokens += cell.unsplit ?? 0;
      }
    }
    const modelUsd = spend === undefined ? undefined : round(spend, 2);
    if (modelUsd === undefined) {
      unpricedModels.push(model);
    } else {
      usd += modelUsd;
    }
    models.push({
      model,
      harnesses: [...new Set(cells.map((c) => c.harness))].sort(),
      tokens: own.tokens,
      share: share(own.tokens, sum.tokens),
      requests: own.requests,
      split: {
        input: own.input,
        output: own.output,
        cacheRead: own.cacheRead,
        cacheWrite: own.cacheWrite,
        cacheWrite5m: own.cacheWrite5m,
        cacheWrite1h: own.cacheWrite1h,
      },
      priced: modelUsd !== undefined,
      ...(modelUsd === undefined ? {} : { usd: modelUsd }),
    });
  }
  models.sort((a, b) => b.tokens - a.tokens);
  const dollars: WrappedData["dollars"] = {
    usd: round(usd, 2),
    pricedTokens: sum.tokens - unpricedTokens,
    unpricedTokens,
    unpricedModels: unpricedModels.sort(),
    prices,
    caveats: CAVEATS,
  };
  return { models, dollars };
};

const harnessesOf = ({
  tokenCells,
  sessionCells,
  prices,
  harnessIds,
  sum,
}: WrappedState): WrappedHarness[] =>
  harnessIds
    .map((harness) => {
      const cells = tokenCells.filter((c) => c.harness === harness);
      const sessions = sessionCells.filter((c) => c.harness === harness);
      const tokens = cells.reduce((a, c) => a + totalOf(c), 0);
      return {
        harness,
        tokens,
        share: share(tokens, sum.tokens),
        sessions: sessionsOf(sessions, "main"),
        subagentSessions: sessionsOf(sessions, "subagent"),
        compactions: sessions.reduce((a, c) => a + c.compactions, 0),
        usd: round(
          cells.reduce((a, c) => a + (cellUsd(c, prices) ?? 0), 0),
          2,
        ),
      };
    })
    .sort((a, b) => b.tokens - a.tokens);

/** Each day's tokens and sessions, the busiest days, and each day's top harnesses and models. */
const daysOf = ({ tokenCells, sessionCells }: WrappedState) => {
  const days = new Map<Day, WrappedDay>();
  const dayOf = (day: Day) => {
    let entry = days.get(day);
    if (!entry) {
      entry = { day, tokens: 0, sessions: 0, subagentSessions: 0, requests: 0 };
      days.set(day, entry);
    }
    return entry;
  };
  const mix = new Map<Day, { h: Map<string, number>; m: Map<string, number> }>();
  for (const cell of tokenCells) {
    const entry = dayOf(cell.day);
    const tokens = totalOf(cell);
    entry.tokens += tokens;
    entry.requests += cell.requests;
    let split = mix.get(cell.day);
    if (!split) {
      split = { h: new Map(), m: new Map() };
      mix.set(cell.day, split);
    }
    add(split.h, cell.harness, tokens);
    add(split.m, modelKey(cell.model), tokens);
  }
  for (const cell of sessionCells) {
    const entry = dayOf(cell.day);
    if (cell.thread === "main") entry.sessions += cell.sessions;
    else entry.subagentSessions += cell.sessions;
  }
  const perDay = [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
  const most = (key: "tokens" | "sessions") =>
    perDay.reduce((best, day) => (day[key] > best[key] ? day : best));
  const top2 = (map: Map<string, number>) => [...map].sort((a, b) => b[1] - a[1]).slice(0, 2);
  const dayMix: Record<Day, WrappedDayMix> = {};
  for (const day of perDay) {
    const split = mix.get(day.day);
    if (split) dayMix[day.day] = { h: top2(split.h), m: top2(split.m) };
  }
  return { perDay, busiestDay: { byTokens: most("tokens"), bySessions: most("sessions") }, dayMix };
};

/** The projects with the most tokens, and how many projects have any. */
const projectsOf = ({ options, tokenCells, sessionCells, sum }: WrappedState) => {
  const projectTokens = new Map<string, number>();
  const projectSessions = new Map<string, number>();
  const projectCompactions = new Map<string, number>();
  for (const cell of tokenCells) add(projectTokens, projectOf(cell.project), totalOf(cell));
  for (const cell of sessionCells) {
    const project = projectOf(cell.project);
    if (cell.thread === "main") add(projectSessions, project, cell.sessions);
    add(projectCompactions, project, cell.compactions);
  }
  const projects: WrappedProject[] = [...projectTokens]
    .sort((a, b) => b[1] - a[1])
    .slice(0, PROJECTS)
    .map(([project, tokens]) => {
      const known =
        options.isPublic && (project === NO_REPOSITORY ? false : options.isPublic(project));
      return {
        project,
        ...(known === undefined ? {} : { public: known }),
        tokens,
        share: share(tokens, sum.tokens),
        sessions: projectSessions.get(project) ?? 0,
        compactions: projectCompactions.get(project) ?? 0,
      };
    });
  return { projects, projectCount: projectTokens.size };
};

const skillsOf = ({ live }: WrappedState): WrappedSkill[] =>
  live
    .flatMap((sheet) =>
      sheet.lines
        .filter((line) => line.ref.kind === "skill")
        .map((line) => ({
          name: line.ref.name,
          harness: sheet.harness,
          ...(line.pack === undefined ? {} : { pack: line.pack }),
          installed: line.scope !== undefined,
          ...(line.managedBy === undefined ? {} : { managedBy: line.managedBy }),
          tokens: line.tokens.value,
          tokensBasis: line.tokens.basis,
          uses: line.use.byModel + line.use.byUser,
          byModel: line.use.byModel,
          byUser: line.use.byUser,
          ...(line.use.lastUsed === undefined ? {} : { lastUsed: line.use.lastUsed }),
          sessionsExposed: line.exposure.sessions,
          exposureShare: line.exposure.share,
        })),
    )
    .sort((a, b) => b.uses - a.uses || b.tokens - a.tokens);

/** The fixes summary.ts lists, each item counted once, priced at the cache-read rate. */
const doctorOf = (
  { report, tokenCells, prices, live }: WrappedState,
  harnesses: WrappedHarness[],
): WrappedDoctor => {
  const mainRequests = new Map<string, number>();
  const readUsd = new Map<string, number>();
  const readTokens = new Map<string, number>();
  for (const cell of tokenCells) {
    if (cell.thread === "main") add(mainRequests, cell.harness, cell.requests);
    const price = priceOf(cell.model, prices);
    if (price) {
      add(readUsd, cell.harness, cell.cacheRead * price.cacheRead);
      add(readTokens, cell.harness, cell.cacheRead);
    }
  }
  const perHarnessDoctor: WrappedDoctorHarness[] = live.map((sheet) => {
    const harness = sheet.harness;
    const found = report.findings.filter((finding) => concerns(finding, sheet));
    const fix = found.filter((finding) => fixesFor(finding, harness).length);
    const ask = found
      .filter((finding) => !fixesFor(finding, harness).length)
      .map((finding) =>
        finding.rule === "expensive-description" ? { ...finding, savesTokens: undefined } : finding,
      );
    const rows = groupBy(fix, (finding) =>
      finding.rule === "dead-pack" ? "dead-skill" : finding.rule,
    );
    const hides = [...(rows.get("dead-skill") ?? []), ...(rows.get("manual-only") ?? [])].flatMap(
      (finding) => fixesFor(finding, harness),
    );
    const descriptions = rows.get("expensive-description");
    if (descriptions) {
      rows.set("expensive-description", survivingDescriptions(descriptions, hides, sheet));
    }
    const breakdown = [...rows]
      .map(([rule, findings]) => {
        const { count, saves } = tally(findings, sheet);
        return { rule, items: count, tokens: saves };
      })
      .filter((row) => row.tokens > 0 || (row.rule === "expensive-description" && row.items > 0))
      .sort((a, b) => b.tokens - a.tokens);
    const applicable = [...rows.values()].flat();
    const applied = unionSavings(applicable, sheet);
    const all = unionSavings([...applicable, ...ask], sheet);
    const contextWindow = sheet.contextWindow ?? BASE;
    const read = readTokens.get(harness) ?? 0;
    const price = read ? (readUsd.get(harness) ?? 0) / read : 0;
    const sessions = harnesses.find((h) => h.harness === harness)?.sessions ?? 0;
    const requests = mainRequests.get(harness) ?? 0;
    const startsWith = sheet.fixedTokens?.value;
    const dollars = (tokens: number, times: number) => round((tokens * times * price) / 1e6, 2);
    return {
      harness,
      ...(startsWith === undefined
        ? {}
        : { startsWith, startsWithPct200k: round((startsWith / BASE) * 100, 1) }),
      contextWindow,
      breakdown,
      applyFixes: { ...saving(applied), pctOwnWindow: pct(applied.tokensPerChat, contextWindow) },
      needsYourOk: saving(unionSavings(ask, sheet)),
      all: saving(all),
      mainSessions: sessions,
      mainRequests: requests,
      cacheReadUsdPerMTok: round(price, 4),
      usd: {
        applyFixes: dollars(applied.tokensPerChat, sessions),
        all: dollars(all.tokensPerChat, sessions),
        applyFixesPerRequest: dollars(applied.tokensPerChat, requests),
        allPerRequest: dollars(all.tokensPerChat, requests),
      },
    };
  });
  const totalUsd = (key: keyof WrappedDoctorHarness["usd"]) =>
    round(
      perHarnessDoctor.reduce((a, h) => a + h.usd[key], 0),
      2,
    );
  return {
    perHarness: perHarnessDoctor,
    total: {
      applyFixes: totalUsd("applyFixes"),
      all: totalUsd("all"),
      applyFixesPerRequest: totalUsd("applyFixesPerRequest"),
      allPerRequest: totalUsd("allPerRequest"),
    },
    settingsFixes: report.findings
      .filter((finding) => SETTINGS.has(finding.rule) || finding.rule === "invisible-skill")
      .flatMap((finding) =>
        [...new Set(finding.where.map((where) => where.harness))].flatMap((harness) => {
          const machines = new Set(
            finding.where
              .filter((where) => where.harness === harness)
              .map((where) => where.machine),
          );
          const set = fixesFor(finding, harness)
            .filter(
              (fix) =>
                fix.action === "set" && (fix.machine === undefined || machines.has(fix.machine)),
            )
            .flatMap((fix) => (fix.set ? [fix.set] : []));
          return set.length
            ? [{ rule: finding.rule, harness, evidence: finding.evidence, set }]
            : [];
        }),
      ),
  };
};

/** Per harness, never summed across harnesses. */
const derivedOf = (
  { report }: WrappedState,
  doctor: WrappedDoctor,
  skills: WrappedSkill[],
  harnesses: WrappedHarness[],
): WrappedDerived => {
  const derivedHarness: Record<string, WrappedDerivedHarness> = {};
  for (const doc of doctor.perHarness) {
    const own = skills.filter((skill) => skill.harness === doc.harness && skill.installed);
    const never = own.filter((skill) => skill.uses === 0);
    const threshold = median(own.map((skill) => skill.tokens));
    const heavy = never
      .filter((skill) => skill.tokens > threshold)
      .sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
    const dead = doc.breakdown.find((row) => row.rule === "dead-skill") ?? { items: 0, tokens: 0 };
    const trim = doc.breakdown.find((row) => row.rule === "expensive-description");
    const tokensOf = (list: WrappedSkill[]) => list.reduce((a, skill) => a + skill.tokens, 0);
    // the hosts that run the harness, as the rules read them; an idle host has nothing to measure
    const rows = report.coverage.filter((row) => row.harness === doc.harness);
    const active = rows.filter((row) => row.installed || row.sessions > 0);
    const hosts = active.length ? active : rows;
    derivedHarness[doc.harness] = {
      installed: own.length,
      neverUsed: { count: never.length, tokensPerChat: tokensOf(never) },
      heavyThreshold: threshold,
      heavyUnused: {
        count: heavy.length,
        tokensPerChat: tokensOf(heavy),
        top: heavy.slice(0, TOP).map(({ name, tokens }) => ({ name, tokens })),
      },
      topUsedSkills: [...own]
        .sort((a, b) => b.uses - a.uses || a.name.localeCompare(b.name))
        .slice(0, TOP)
        .map(({ name, uses, tokens }) => ({ name, uses, tokens })),
      // every one of them has to record both kinds of call, as the dead-skill rule asks
      usesMeasured:
        hosts.length > 0 &&
        hosts.every((row) => row.signals.modelUse !== "none" && row.signals.userUse !== "none"),
      contextBack: {
        tokensPerChat: doc.applyFixes.tokensPerChat,
        pct200k: doc.applyFixes.pct200k,
        items: doc.applyFixes.items,
        removeUnused: { items: dead.items, tokens: dead.tokens },
        trimDescriptions: { items: trim?.items ?? 0, tokens: trim?.tokens ?? 0 },
        withYourOk: { tokensPerChat: doc.all.tokensPerChat, pct200k: doc.all.pct200k },
        contextWindow: doc.contextWindow,
        ...(doc.startsWith === undefined ? {} : { startsWith: doc.startsWith }),
        mainRequests: doc.mainRequests,
        perRequestTokens: doc.applyFixes.tokensPerChat * doc.mainRequests,
        perRequestUsd: doc.usd.applyFixesPerRequest,
        withYourOkPerRequestTokens: doc.all.tokensPerChat * doc.mainRequests,
        withYourOkPerRequestUsd: doc.usd.allPerRequest,
      },
    };
  }
  const tokensByHarness = (harness: string) =>
    harnesses.find((h) => h.harness === harness)?.tokens ?? 0;
  const headlineHarness = Object.keys(derivedHarness).reduce<string | undefined>(
    (best, harness) =>
      best === undefined || tokensByHarness(harness) > tokensByHarness(best) ? harness : best,
    undefined,
  );
  return {
    ...(headlineHarness === undefined ? {} : { headlineHarness }),
    perHarness: derivedHarness,
  };
};

/**
 * The data loadsheet Wrapped reads, from a Report's usage, sheets and findings. Undefined when the
 * Report has no token usage, as a pack or a shared Report has none.
 */
export const wrappedData = (
  report: Report,
  options: WrappedOptions = {},
): WrappedData | undefined => {
  const tokenCells = report.usage?.tokens ?? [];
  const sum = sumTokens(tokenCells);
  // rows that add up to no tokens have nothing to tell; the page shows its empty state
  if (!sum.tokens) return undefined;
  const sessionCells: UsageSessionCell[] = report.usage?.sessions ?? [];
  const state: WrappedState = {
    report,
    options,
    tokenCells,
    sessionCells,
    prices: options.prices ?? PRICES,
    harnessIds: [...new Set([...tokenCells, ...sessionCells].map((c) => c.harness))].sort(),
    live: report.sheet.filter((sheet) => sheet.sessions > 0),
    sum,
  };
  const { models, dollars } = modelsOf(state);
  const harnesses = harnessesOf(state);
  const skills = skillsOf(state);
  const doctor = doctorOf(state, harnesses);
  const { projects, projectCount } = projectsOf(state);
  const rhythm = rhythmOf(report, options.timeZone);
  const agentTime = agentTimeOf(tokenCells);
  const limits = limitsOf(
    report.usage?.limits ?? [],
    tokenCells,
    report.usage?.hours ?? [],
    state.prices,
  );
  const together = togetherOf(report, options.timeZone);
  const turnLengths = turnLengthsOf(report.usage?.turns ?? []);
  const tone = toneOf(report.usage?.turns ?? [], sessionCells);
  return {
    schema: "loadsheet-wrapped/1",
    generatedAt: report.generatedAt,
    tool: report.tool,
    window: windowOf(state),
    totals: totalsOf(state),
    dollars,
    ...daysOf(state),
    projects,
    projectCount,
    models,
    harnesses,
    skills,
    doctor,
    derived: derivedOf(state, doctor, skills, harnesses),
    ...(rhythm ? { rhythm } : {}),
    ...(agentTime ? { agentTime } : {}),
    ...(together ? { together } : {}),
    ...(turnLengths ? { turnLengths } : {}),
    ...(limits ? { limits } : {}),
    ...(tone ? { tone } : {}),
    ...(options.icons ? { icons: options.icons } : {}),
    ...(options.favicons ? { favicons: options.favicons } : {}),
  };
};
