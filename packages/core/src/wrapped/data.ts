import type {
  Day,
  Finding,
  Report,
  Sheet,
  UsageSessionCell,
  UsageTokenCell,
  UsageTurnCell,
} from "@loadsheet/schema";
import { compare, daysBetween } from "../common.ts";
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
  ModelPrice,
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
  WrappedWindow,
} from "./types.ts";
import {
  add,
  agentTimeFrom,
  conversationCounts,
  CAVEATS,
  groupBy,
  hourlyUsage,
  limitsFrom,
  modelKey,
  pct,
  priceCost,
  priceOf,
  PRICES,
  round,
  share,
  sumTokens,
  totalOf,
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

interface ModelAcc {
  mIdx: number;
  hMask: number;
  harnesses: Set<string>;
  tokens: number;
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  spend: number | undefined;
}

interface HarnessAcc {
  hIdx: number;
  bit: number;
  days: Set<Day>;
  tokens: number;
  sessions: number;
  subagentSessions: number;
  compactions: number;
  usd: number;
  mainRequests: number;
  readUsd: number;
  readTokens: number;
}

interface DayAcc {
  row: WrappedDay;
  hMask: number;
  h: number[];
  m: number[];
  harnessOrder: number[];
  modelOrder: number[];
}

interface ProjectAcc {
  tokens: number;
  hasTokens: boolean;
  sessions: number;
  compactions: number;
}

const emptyHarnessAcc = (hIdx: number): HarnessAcc => ({
  hIdx,
  // Beyond 30 harnesses a zero bit always falls through to the Set.
  bit: hIdx < 30 ? 1 << hIdx : 0,
  days: new Set(),
  tokens: 0,
  sessions: 0,
  subagentSessions: 0,
  compactions: 0,
  usd: 0,
  mainRequests: 0,
  readUsd: 0,
  readTokens: 0,
});

// Keep each day's first-seen order for ties, even when a model debuted earlier on another day.
const addToMix = (counts: number[], order: number[], index: number, tokens: number) => {
  const prior = counts[index];
  if (prior === undefined) order.push(index);
  counts[index] = (prior ?? 0) + tokens;
};

const top2 = (counts: number[], order: number[], names: string[]): [string, number][] => {
  let first = -1;
  let second = -1;
  for (const index of order) {
    if (first < 0 || counts[index]! > counts[first]!) {
      second = first;
      first = index;
    } else if (second < 0 || counts[index]! > counts[second]!) {
      second = index;
    }
  }
  const top: [string, number][] = [];
  if (first >= 0) top.push([names[first]!, counts[first]!]);
  if (second >= 0) top.push([names[second]!, counts[second]!]);
  return top;
};

interface ModelInfo {
  price: ModelPrice | undefined;
  acc: ModelAcc;
}

/** Single pass over token, session and turn cells to compute totals, window, models, harnesses, days and projects. */
const aggregateUsage = (
  report: Report,
  options: WrappedOptions,
  tokenCells: UsageTokenCell[],
  sessionCells: UsageSessionCell[],
  turns: UsageTurnCell[],
  prices: PriceTable,
) => {
  const sum = sumTokens([]);
  const modelCache = new Map<string, ModelInfo>();
  const projectCache = new Map<string, ProjectAcc>();
  const modelsMap = new Map<string, ModelAcc>();
  const harnessesMap = new Map<string, HarnessAcc>();
  const daysMap = new Map<Day, DayAcc>();
  const projectsMap = new Map<string, ProjectAcc>();
  const conversations = conversationCounts();
  const usdOn = new Map<Day, number>();
  let mainSeconds = 0;
  let subSeconds = 0;
  let unpricedTokens = 0;

  let lastDayAcc: DayAcc | undefined;
  const dayFor = (day: Day) => {
    if (lastDayAcc?.row.day === day) return lastDayAcc;
    let acc = daysMap.get(day);
    if (!acc) {
      acc = {
        row: { day, tokens: 0, sessions: 0, subagentSessions: 0, requests: 0 },
        hMask: 0,
        h: [],
        m: [],
        harnessOrder: [],
        modelOrder: [],
      };
      daysMap.set(day, acc);
    }
    return (lastDayAcc = acc);
  };

  let lastHarness: string | undefined;
  let lastHarnessAcc: HarnessAcc;
  const harnessFor = (id: string, day: DayAcc) => {
    if (id !== lastHarness) {
      lastHarness = id;
      let h = harnessesMap.get(id);
      if (!h) {
        h = emptyHarnessAcc(harnessesMap.size);
        harnessesMap.set(id, h);
      }
      lastHarnessAcc = h;
    }
    const h = lastHarnessAcc;
    if (!(day.hMask & h.bit)) {
      day.hMask |= h.bit;
      h.days.add(day.row.day);
    }
    return h;
  };

  let lastProject: string | undefined;
  let lastProjectAcc: ProjectAcc;
  const projectFor = (raw: string, hasTokens: boolean) => {
    if (raw === lastProject) return lastProjectAcc;
    lastProject = raw;
    let p = projectCache.get(raw);
    if (!p) {
      const project = projectOf(raw);
      p = projectsMap.get(project);
      if (!p) {
        p = { tokens: 0, hasTokens, sessions: 0, compactions: 0 };
        projectsMap.set(project, p);
      }
      projectCache.set(raw, p);
    }
    return (lastProjectAcc = p);
  };

  let lastModel: string | undefined;
  let lastInfo: ModelInfo;

  for (const cell of tokenCells) {
    const tokens = totalOf(cell);
    const unsplit = cell.unsplit ?? 0;
    sum.input += cell.input;
    sum.output += cell.output;
    sum.reasoning += cell.reasoning;
    sum.cacheRead += cell.cacheRead;
    sum.cacheWrite += cell.cacheWrite;
    sum.cacheWrite5m += cell.cacheWrite5m;
    sum.cacheWrite1h += cell.cacheWrite1h;
    sum.unsplit += unsplit;
    sum.requests += cell.requests;
    sum.tokens += tokens;

    let info = cell.model === lastModel ? lastInfo! : modelCache.get(cell.model);
    if (!info) {
      const key = modelKey(cell.model);
      let acc = modelsMap.get(key);
      if (!acc) {
        acc = {
          mIdx: modelsMap.size,
          hMask: 0,
          harnesses: new Set(),
          tokens: 0,
          requests: 0,
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite5m: 0,
          cacheWrite1h: 0,
          spend: undefined,
        };
        modelsMap.set(key, acc);
      }
      info = { price: priceOf(cell.model, prices), acc };
      modelCache.set(cell.model, info);
    }
    lastModel = cell.model;
    lastInfo = info;
    const { price, acc: m } = info;
    const cost = price ? priceCost(cell, price) : undefined;

    const d = dayFor(cell.day);
    const h = harnessFor(cell.harness, d);
    if (!(m.hMask & h.bit)) {
      m.hMask |= h.bit;
      m.harnesses.add(cell.harness);
    }
    m.tokens += tokens;
    m.requests += cell.requests;
    m.input += cell.input;
    m.output += cell.output;
    m.cacheRead += cell.cacheRead;
    m.cacheWrite += cell.cacheWrite;
    m.cacheWrite5m += cell.cacheWrite5m;
    m.cacheWrite1h += cell.cacheWrite1h;
    if (cost === undefined) {
      unpricedTokens += tokens;
    } else {
      m.spend = (m.spend ?? 0) + cost;
      unpricedTokens += unsplit;
    }

    h.tokens += tokens;
    if (cost !== undefined) {
      h.usd += cost;
      if (cell.harness === "codex") add(usdOn, cell.day, cost);
    }
    if (cell.thread === "main") {
      h.mainRequests += cell.requests;
      mainSeconds += cell.activeSeconds ?? 0;
    } else subSeconds += cell.activeSeconds ?? 0;
    if (price) {
      h.readUsd += cell.cacheRead * price.cacheRead;
      h.readTokens += cell.cacheRead;
    }

    d.row.tokens += tokens;
    d.row.requests += cell.requests;
    addToMix(d.h, d.harnessOrder, h.hIdx, tokens);
    addToMix(d.m, d.modelOrder, m.mIdx, tokens);
    projectFor(cell.project, true).tokens += tokens;
  }

  // rows that add up to no tokens have nothing to tell; the page shows its empty state
  if (!sum.tokens) return undefined;

  let mainSessions = 0;
  let subagentSessions = 0;
  let compactions = 0;
  let manualCompactions = 0;
  let sessionsCompacted = 0;
  for (const cell of sessionCells) {
    const isMain = cell.thread === "main";
    const isSub = cell.thread === "subagent";
    if (isMain) {
      mainSessions += cell.sessions;
      sessionsCompacted += cell.compacted;
    } else if (isSub) {
      subagentSessions += cell.sessions;
    }
    compactions += cell.compactions;
    manualCompactions += cell.manualCompactions;

    conversations.session(cell);
    const d = dayFor(cell.day);
    const h = harnessFor(cell.harness, d);
    if (isMain) h.sessions += cell.sessions;
    else if (isSub) h.subagentSessions += cell.sessions;
    h.compactions += cell.compactions;
    if (isMain) d.row.sessions += cell.sessions;
    else d.row.subagentSessions += cell.sessions;

    const p = projectFor(cell.project, false);
    if (isMain) p.sessions += cell.sessions;
    p.compactions += cell.compactions;
  }

  // a day counts once a harness used tokens, started a session or started a turn: a turn cancelled
  // before its first token still shows the day was worked. Turns count only for a harness with a row.
  for (const cell of turns) {
    conversations.turn(cell);
    if (cell.turns > 0) harnessesMap.get(cell.harness)?.days.add(cell.day);
  }

  const harnessNames = [...harnessesMap.keys()];
  const modelNames = [...modelsMap.keys()];
  const harnessIds = [...harnessNames].sort();
  const perHarness: WrappedWindow["perHarness"] = {};
  let firstDay = "";
  let lastDay = "";
  let activeDays = 0;
  if (harnessIds.length === 1) {
    const id = harnessIds[0]!;
    const sorted = [...harnessesMap.get(id)!.days].sort(compare);
    perHarness[id] = sorted;
    firstDay = sorted[0]!;
    lastDay = sorted[sorted.length - 1]!;
    activeDays = sorted.length;
  } else {
    const allDays = new Set<Day>();
    for (const id of harnessIds) {
      const sorted = [...harnessesMap.get(id)!.days].sort(compare);
      perHarness[id] = sorted;
      if (!firstDay || sorted[0]! < firstDay) firstDay = sorted[0]!;
      const last = sorted[sorted.length - 1]!;
      if (!lastDay || last > lastDay) lastDay = last;
      for (const day of sorted) allDays.add(day);
    }
    activeDays = allDays.size;
  }
  const window: WrappedWindow = {
    report: report.window,
    perHarness,
    firstDay,
    lastDay,
    days: daysBetween(firstDay, lastDay),
    activeDays,
    requestedDays: report.config.window,
    ...(report.config.usageWindow === undefined ? {} : { usageDays: report.config.usageWindow }),
  };

  const totals: WrappedData["totals"] = {
    ...sum,
    sessions: {
      main: mainSessions,
      subagent: subagentSessions,
      all: mainSessions + subagentSessions,
    },
    compactions,
    manualCompactions,
    sessionsCompacted,
  };

  const models: WrappedModel[] = [];
  const unpricedModels: string[] = [];
  let usd = 0;
  for (const [model, own] of modelsMap) {
    const modelUsd = own.spend === undefined ? undefined : round(own.spend, 2);
    if (modelUsd === undefined) {
      unpricedModels.push(model);
    } else {
      usd += modelUsd;
    }
    models.push({
      model,
      harnesses: [...own.harnesses].sort(),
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

  const harnesses: WrappedHarness[] = harnessIds
    .map((harness) => {
      const h = harnessesMap.get(harness)!;
      return {
        harness,
        tokens: h.tokens,
        share: share(h.tokens, sum.tokens),
        sessions: h.sessions,
        subagentSessions: h.subagentSessions,
        compactions: h.compactions,
        usd: round(h.usd, 2),
      };
    })
    .sort((a, b) => b.tokens - a.tokens);

  const perDay = [...daysMap.values()].map((d) => d.row).sort((a, b) => compare(a.day, b.day));
  const most = (key: "tokens" | "sessions") =>
    perDay.reduce((best, day) => (day[key] > best[key] ? day : best));
  const dayMix: Record<Day, WrappedDayMix> = {};
  for (const day of perDay) {
    const split = daysMap.get(day.day)!;
    if (split.harnessOrder.length)
      dayMix[day.day] = {
        h: top2(split.h, split.harnessOrder, harnessNames),
        m: top2(split.m, split.modelOrder, modelNames),
      };
  }

  const tokenProjects: [string, ProjectAcc][] = [];
  for (const entry of projectsMap) if (entry[1].hasTokens) tokenProjects.push(entry);
  const projects: WrappedProject[] = tokenProjects
    .sort((a, b) => b[1].tokens - a[1].tokens)
    .slice(0, PROJECTS)
    .map(([project, acc]) => {
      const known =
        options.isPublic && (project === NO_REPOSITORY ? false : options.isPublic(project));
      return {
        project,
        ...(known === undefined ? {} : { public: known }),
        tokens: acc.tokens,
        share: share(acc.tokens, sum.tokens),
        sessions: acc.sessions,
        compactions: acc.compactions,
      };
    });

  return {
    window,
    totals,
    models,
    dollars,
    harnesses,
    harnessesMap,
    perDay,
    busiestDay: { byTokens: most("tokens"), bySessions: most("sessions") },
    dayMix,
    projects,
    projectCount: tokenProjects.length,
    agentTime: agentTimeFrom(mainSeconds, subSeconds),
    usdOn,
    ...conversations.result(),
  };
};

const skillsOf = (live: Sheet[]) => {
  const skills: WrappedSkill[] = [];
  for (const sheet of live) {
    for (const line of sheet.lines) {
      if (line.ref.kind !== "skill") continue;
      const skill: WrappedSkill = {
        name: line.ref.name,
        harness: sheet.harness,
        installed: line.scope !== undefined,
        tokens: line.tokens.value,
        tokensBasis: line.tokens.basis,
        uses: line.use.byModel + line.use.byUser,
        byModel: line.use.byModel,
        byUser: line.use.byUser,
        sessionsExposed: line.exposure.sessions,
        exposureShare: line.exposure.share,
      };
      if (line.pack !== undefined) skill.pack = line.pack;
      if (line.managedBy !== undefined) skill.managedBy = line.managedBy;
      if (line.use.lastUsed !== undefined) skill.lastUsed = line.use.lastUsed;
      skills.push(skill);
    }
  }
  skills.sort((a, b) => b.uses - a.uses || b.tokens - a.tokens);
  const installed = new Map<string, WrappedSkill[]>();
  for (const skill of skills) {
    if (!skill.installed) continue;
    const own = installed.get(skill.harness);
    if (own) own.push(skill);
    else installed.set(skill.harness, [skill]);
  }
  return { skills, installed };
};

/** The fixes summary.ts lists, each item counted once, priced at the cache-read rate. */
const doctorOf = (
  report: Report,
  live: Sheet[],
  harnessesMap: Map<string, HarnessAcc>,
): WrappedDoctor => {
  const byHarness = new Map<string, Finding[]>();
  const settingsFixes: WrappedDoctor["settingsFixes"] = [];
  const seen = new Set<string>();
  for (const finding of report.findings) {
    seen.clear();
    const settings = SETTINGS.has(finding.rule) || finding.rule === "invisible-skill";
    for (const { harness } of finding.where) {
      if (seen.has(harness)) continue;
      seen.add(harness);
      const own = byHarness.get(harness);
      if (own) own.push(finding);
      else byHarness.set(harness, [finding]);
      if (!settings) continue;
      const set = [];
      for (const fix of fixesFor(finding, harness)) {
        if (fix.action !== "set" || !fix.set) continue;
        if (
          fix.machine === undefined ||
          finding.where.some((where) => where.harness === harness && where.machine === fix.machine)
        )
          set.push(fix.set);
      }
      if (set.length)
        settingsFixes.push({ rule: finding.rule, harness, evidence: finding.evidence, set });
    }
  }
  const perHarnessDoctor: WrappedDoctorHarness[] = live.map((sheet) => {
    const harness = sheet.harness;
    const fix: Finding[] = [];
    const ask: Finding[] = [];
    for (const finding of byHarness.get(harness) ?? []) {
      if (!concerns(finding, sheet)) continue;
      if (fixesFor(finding, harness).length) fix.push(finding);
      else
        ask.push(
          finding.rule === "expensive-description"
            ? { ...finding, savesTokens: undefined }
            : finding,
        );
    }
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
    const h = harnessesMap.get(harness);
    const read = h?.readTokens ?? 0;
    const price = read ? (h?.readUsd ?? 0) / read : 0;
    const sessions = h?.sessions ?? 0;
    const requests = h?.mainRequests ?? 0;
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
    settingsFixes,
  };
};

let skillNames: Intl.Collator | undefined;

const topSkills = (skills: WrappedSkill[], by: "tokens" | "uses") => {
  const top: WrappedSkill[] = [];
  const { compare: byName } = (skillNames ??= new Intl.Collator());
  for (const skill of skills) {
    let i = top.length;
    while (i > 0) {
      const prev = top[i - 1]!;
      if (prev[by] > skill[by] || (prev[by] === skill[by] && byName(prev.name, skill.name) <= 0))
        break;
      i--;
    }
    if (i < TOP) {
      top.splice(i, 0, skill);
      if (top.length > TOP) top.pop();
    }
  }
  return top;
};

/** Per harness, never summed across harnesses. */
const derivedOf = (
  report: Report,
  doctor: WrappedDoctor,
  installed: Map<string, WrappedSkill[]>,
  harnesses: WrappedHarness[],
): WrappedDerived => {
  const derivedHarness: Record<string, WrappedDerivedHarness> = {};
  for (const doc of doctor.perHarness) {
    const own = installed.get(doc.harness) ?? [];
    const never = own.filter((skill) => skill.uses === 0);
    const threshold = median(own.map((skill) => skill.tokens));
    const heavy = never.filter((skill) => skill.tokens > threshold);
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
        top: topSkills(heavy, "tokens").map(({ name, tokens }) => ({ name, tokens })),
      },
      topUsedSkills: topSkills(own, "uses").map(({ name, uses, tokens }) => ({
        name,
        uses,
        tokens,
      })),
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
  if (!tokenCells.length) return undefined;
  const sessionCells: UsageSessionCell[] = report.usage?.sessions ?? [];
  const turns: UsageTurnCell[] = report.usage?.turns ?? [];
  const prices = options.prices ?? PRICES;
  const aggregated = aggregateUsage(report, options, tokenCells, sessionCells, turns, prices);
  if (!aggregated) return undefined;
  const live = report.sheet.filter((sheet) => sheet.sessions > 0);
  const { skills, installed } = skillsOf(live);
  const doctor = doctorOf(report, live, aggregated.harnessesMap);
  const { agentTime, turnLengths, tone, usdOn } = aggregated;
  const { rhythm, together, requestsAt } = hourlyUsage(report.usage?.hours ?? [], options.timeZone);
  const limits = limitsFrom(report.usage?.limits ?? [], usdOn, requestsAt);
  return {
    schema: "loadsheet-wrapped/1",
    generatedAt: report.generatedAt,
    tool: report.tool,
    window: aggregated.window,
    totals: aggregated.totals,
    dollars: aggregated.dollars,
    perDay: aggregated.perDay,
    busiestDay: aggregated.busiestDay,
    dayMix: aggregated.dayMix,
    projects: aggregated.projects,
    projectCount: aggregated.projectCount,
    models: aggregated.models,
    harnesses: aggregated.harnesses,
    skills,
    doctor,
    derived: derivedOf(report, doctor, installed, aggregated.harnesses),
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
