// What each Fact adds to the counters: the one place a Fact turns into cells.
import { TURN_LENGTH_SECONDS } from "@loadsheet/schema/helpers";
import type { Fact } from "./index.ts";
import { addTone } from "./sum-cells.ts";
import type { Accumulator } from "./sum.ts";

type FactOf<T extends Fact["type"]> = Extract<Fact, { type: T }>;

const addUsageTokens = (sum: Accumulator, harness: string, fact: FactOf<"usage-tokens">): void => {
  // Each part is held to its whole here, so every cell keeps the schema's bounds.
  const write5m = Math.min(fact.cacheWrite5m, fact.cacheWrite);
  const requests = fact.requests ?? 1;
  const reasoning = Math.min(fact.reasoning, fact.output);
  const write1h = Math.min(fact.cacheWrite1h, fact.cacheWrite - write5m);
  if (sum.queries !== "thread") {
    const cell = sum.usageTokens(
      fact.day,
      harness,
      fact.via,
      fact.project,
      fact.thread,
      fact.model,
    );
    cell.requests += requests;
    cell.input += fact.input;
    cell.output += fact.output;
    cell.reasoning += reasoning;
    cell.cacheRead += fact.cacheRead;
    cell.cacheWrite += fact.cacheWrite;
    cell.cacheWrite5m += write5m;
    cell.cacheWrite1h += write1h;
    cell.cacheRewrite += Math.min(fact.cacheRewrite, fact.cacheWrite);
    // Written only when some are counted, so cells without any keep their shape.
    if (fact.unsplit) cell.unsplit = (cell.unsplit ?? 0) + fact.unsplit;
    if (fact.activeSeconds) cell.activeSeconds = (cell.activeSeconds ?? 0) + fact.activeSeconds;
  }
  if (!fact.threadId) return;
  const tokens = fact.input + fact.output + fact.cacheRead + fact.cacheWrite + (fact.unsplit ?? 0);
  if (sum.report) {
    const thread = sum.usageThread(fact.day, harness, fact.via, fact.project, fact.threadId);
    thread.requests += requests;
    thread.tokens += tokens;
  }
  if (fact.at === undefined) return;
  const { threadId: id, via, agent, project, model, at } = fact;
  if (sum.report && !fact.offTimeline)
    sum.runs("activity", harness, id, via, agent, project, model).push(at, at, requests);
  if (sum.queries === "none" || !sum.keepUsage(fact.day)) return;
  const context = fact.input + fact.cacheRead + fact.cacheWrite;
  // -1 when the harness records no prompts, so the turn is unknown.
  if (sum.queries !== "thread" && !fact.offTimeline)
    sum
      .runs("spend", harness, id, via, agent, project, model)
      .push(at, at, requests, tokens, context, fact.since ?? -1);
  if (!sum.threadDetails) return;
  sum.addThreadTokensDirect(
    fact.day,
    harness,
    id,
    agent,
    via,
    project,
    model,
    requests,
    fact.input,
    fact.output,
    reasoning,
    fact.cacheRead,
    fact.cacheWrite,
    write5m,
    write1h,
    fact.unsplit ?? 0,
    fact.activeSeconds ?? 0,
    at,
    at,
  );
};

const addUsagePull = (sum: Accumulator, harness: string, fact: FactOf<"usage-pull">): void => {
  const { day, via, project, model, state, threadId, linkedAt } = fact;
  sum.link({
    day,
    harness,
    via,
    project,
    model,
    state,
    ...(threadId === undefined ? {} : { id: threadId }),
    ...(linkedAt === undefined ? {} : { linkedAt }),
  });
  if (!sum.report) return;
  const cell = sum.usagePull(fact.day, harness, fact.via, fact.project, fact.model);
  cell.pulls += 1;
  cell[fact.state] += 1;
  if (fact.state === "open" && fact.stale) cell.stale += 1;
  const merge = fact.state === "merged" ? Math.max(0, Math.round(fact.mergeSeconds ?? 0)) : 0;
  if (fact.state === "merged") {
    cell.mergeSeconds += merge;
    if (merge <= 3600) cell.mergedIn1h += 1;
    if (merge <= 86_400) cell.mergedIn1d += 1;
  }
  if (fact.commits !== undefined) {
    const after = Math.min(fact.commitsAfterOpen ?? 0, fact.commits);
    cell.checked += 1;
    cell.commits += fact.commits;
    cell.commitsAfterOpen += after;
    if (fact.state === "merged") {
      cell.checkedMerged += 1;
      if (after === 0) cell.oneShot += 1;
    }
  }
};

/** Adds one Fact a transcript of `harness` gave to the counters. */
export const addFact = (sum: Accumulator, harness: string, fact: Fact): void => {
  switch (fact.type) {
    case "session":
      if (sum.queries === "thread") return;
      sum.session(fact.day, harness, fact.via).sessions += 1;
      if (sum.report && fact.version !== undefined) {
        sum.versionDirect(harness, fact.day, fact.version);
      }
      return;
    case "tokens": {
      if (sum.queries === "thread") return;
      const cell = sum.session(fact.day, harness, fact.via);
      cell.fixedTokens += fact.tokens;
      cell.measured += 1;
      if (
        (sum.queries === "all" || sum.queries === "audit") &&
        fact.threadId !== undefined &&
        fact.at !== undefined &&
        fact.project !== undefined
      ) {
        const { day, via, project, at, tokens } = fact;
        sum.firstDirect(day, harness, via, project, fact.threadId, at, tokens);
      }
      return;
    }
    case "window":
      if (sum.report) sum.windowDirect(harness, fact.day, fact.tokens);
      return;
    case "listed": {
      if (sum.queries !== "thread" && fact.item.startsWith("skill:"))
        sum.listedSkill(fact.day, fact.item);
      if (!sum.report) return;
      const cell = sum.cell(fact.day, harness, fact.via, fact.item);
      cell.sessions += 1;
      cell.chars += fact.chars;
      if (fact.bare) cell.bare += 1;
      return;
    }
    case "used": {
      if (!sum.report) return;
      const cell = sum.cell(fact.day, harness, fact.via, fact.item);
      if (fact.by === "model") cell.byModel += 1;
      else cell.byUser += 1;
      return;
    }
    case "usage-session":
      if (sum.report)
        sum.usageSession(fact.day, harness, fact.via, fact.project, fact.thread).sessions += 1;
      return;
    case "compaction": {
      if (sum.report) {
        const cell = sum.usageSession(fact.day, harness, fact.via, fact.project, fact.thread);
        cell.compactions += 1;
        if (fact.first) cell.compacted += 1;
        if (fact.manual) cell.manualCompactions += 1;
      }
      if (sum.threadDetails && fact.threadId !== undefined && sum.keepUsage(fact.day)) {
        const { day, threadId: id, thread, agent } = fact;
        sum.addThreadCompactions(
          { day, harness, id, thread, ...(agent === undefined ? {} : { agent }) },
          { compactions: 1, manual: fact.manual ? 1 : 0 },
        );
      }
      return;
    }
    case "usage-spoke": {
      if (!sum.report) return;
      const cell = sum.usageSession(fact.day, harness, fact.via, fact.project, fact.thread);
      cell.spoke = (cell.spoke ?? 0) + 1;
      return;
    }
    case "usage-yelled": {
      if (!sum.report) return;
      const cell = sum.usageSession(fact.day, harness, fact.via, fact.project, fact.thread);
      cell.yelled = (cell.yelled ?? 0) + 1;
      return;
    }
    case "usage-tokens":
      addUsageTokens(sum, harness, fact);
      return;
    case "usage-turn": {
      if (!sum.report) return;
      const cell = sum.usageTurn(fact.day, harness, fact.via, fact.project, fact.thread);
      cell.turns += fact.turns ?? 0;
      cell.interrupted += fact.interrupted ?? 0;
      cell.timed += fact.timed ?? 0;
      cell.durationMs += fact.durationMs ?? 0;
      cell.toolCalls += fact.toolCalls ?? 0;
      cell.withSubagents += fact.withSubagents ?? 0;
      if (fact.longer?.length) {
        const longer = (cell.longer ??= TURN_LENGTH_SECONDS.map(() => 0));
        for (const index of fact.longer) longer[index]! += 1;
      }
      addTone(cell, fact);
      return;
    }
    case "usage-hour": {
      if (!sum.report) return;
      const cell = sum.usageHour(fact.day, harness, fact.thread, fact.hour);
      cell.requests += fact.requests ?? 0;
      cell.turns += fact.turns ?? 0;
      if (fact.activeSeconds) cell.activeSeconds = (cell.activeSeconds ?? 0) + fact.activeSeconds;
      return;
    }
    case "usage-tool":
      if (sum.threadDetails && fact.threadId !== undefined && sum.keepUsage(fact.day)) {
        const { day, threadId: id, agent } = fact;
        if (fact.named !== undefined) {
          sum.addThreadTools(day, harness, id, agent, fact.tool, -1);
          sum.addThreadTools(day, harness, id, agent, fact.named, 1);
        } else
          sum.addThreadTools(
            day,
            harness,
            id,
            agent,
            fact.threadTool ?? fact.tool,
            fact.calls ?? 1,
            fact.errors,
          );
      }
      if (!sum.report || fact.calls === 0) return;
      sum.addUsageTool(
        fact.day,
        harness,
        fact.thread,
        fact.tool,
        fact.calls ?? 1,
        fact.unattributedMcp,
      );
      return;
    case "usage-skill":
      if (sum.queries === "thread") return;
      sum.addUsageSkill(
        fact.day,
        harness,
        fact.via,
        fact.project,
        fact.thread,
        fact.item,
        fact.calls ?? 1,
      );
      return;
    case "usage-limit": {
      if (!sum.report) return;
      const { day, windowMinutes, usedPercent, at, resetsAt } = fact;
      const reading = usedPercent !== undefined && at !== undefined;
      sum.usageLimit({
        day,
        harness,
        windowMinutes,
        reached: fact.reached ?? 0,
        ...(reading ? { usedPercent, at, peakUsedPercent: usedPercent } : {}),
        ...(reading && resetsAt !== undefined ? { resetsAt } : {}),
      });
      return;
    }
    case "usage-pull":
      addUsagePull(sum, harness, fact);
      return;
    case "usage-lineage": {
      const { threadId: id, thread, title, opener, relation } = fact;
      sum.threadLink({
        harness,
        id,
        thread,
        ...(title === undefined ? {} : { title }),
        ...(opener === undefined ? {} : { opener, relation: relation ?? "other" }),
      });
      return;
    }
    case "usage-title":
      if (sum.queries !== "audit") sum.titleDirect(harness, fact.threadId, fact.title);
      return;
    case "usage-agent":
      sum.agentDirect(harness, fact.threadId, fact.agent, fact.agentType, fact.parent);
      return;
    case "usage-wake": {
      const { day, via, project, kind } = fact;
      sum.addWakes({ day, harness, via, project, id: fact.threadId, kind }, 1);
    }
  }
};
