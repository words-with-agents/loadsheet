// What each Fact adds to the counters: the one place a Fact turns into cells.
import { TURN_LENGTH_SECONDS } from "@loadsheet/schema";
import type { Fact } from "./index.ts";
import { addTone } from "./sum-cells.ts";
import type { Accumulator } from "./sum.ts";

type FactOf<T extends Fact["type"]> = Extract<Fact, { type: T }>;

const addUsageTokens = (sum: Accumulator, harness: string, fact: FactOf<"usage-tokens">): void => {
  const cell = sum.usageTokens(fact.day, harness, fact.via, fact.project, fact.thread, fact.model);
  // Each part is held to its whole here, so every cell keeps the schema's bounds.
  const write5m = Math.min(fact.cacheWrite5m, fact.cacheWrite);
  cell.requests += fact.requests ?? 1;
  cell.input += fact.input;
  cell.output += fact.output;
  cell.reasoning += Math.min(fact.reasoning, fact.output);
  cell.cacheRead += fact.cacheRead;
  cell.cacheWrite += fact.cacheWrite;
  cell.cacheWrite5m += write5m;
  cell.cacheWrite1h += Math.min(fact.cacheWrite1h, fact.cacheWrite - write5m);
  cell.cacheRewrite += Math.min(fact.cacheRewrite, fact.cacheWrite);
  // Written only when some are counted, so cells without any keep their shape.
  if (fact.unsplit) cell.unsplit = (cell.unsplit ?? 0) + fact.unsplit;
  if (fact.activeSeconds) cell.activeSeconds = (cell.activeSeconds ?? 0) + fact.activeSeconds;
  if (!fact.threadId) return;
  const requests = fact.requests ?? 1;
  const tokens = fact.input + fact.output + fact.cacheRead + fact.cacheWrite + (fact.unsplit ?? 0);
  const thread = sum.usageThread(fact.day, harness, fact.via, fact.project, fact.threadId);
  thread.requests += requests;
  thread.tokens += tokens;
  if (fact.at === undefined) return;
  const { threadId: id, via, agent, project, model, at } = fact;
  if (!fact.offTimeline)
    sum.runs("activity", harness, id, via, agent, project, model).push(at, at, requests);
  if (sum.queries === "none" || !sum.keepUsage(fact.day)) return;
  const context = fact.input + fact.cacheRead + fact.cacheWrite;
  // -1 when the harness records no prompts, so the turn is unknown.
  if (!fact.offTimeline)
    sum
      .runs("spend", harness, id, via, agent, project, model)
      .push(at, at, requests, tokens, context, fact.since ?? -1);
  if (sum.queries !== "all") return;
  sum.addThreadTokens({
    harness,
    id,
    via,
    ...(agent === undefined ? {} : { agent }),
    project,
    model,
    day: fact.day,
    first: fact.at,
    last: fact.at,
    requests,
    input: fact.input,
    output: fact.output,
    reasoning: Math.min(fact.reasoning, fact.output),
    cacheRead: fact.cacheRead,
    cacheWrite: fact.cacheWrite,
    cacheWrite5m: write5m,
    cacheWrite1h: Math.min(fact.cacheWrite1h, fact.cacheWrite - write5m),
    unsplit: fact.unsplit ?? 0,
    activeSeconds: fact.activeSeconds ?? 0,
  });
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
      sum.session(fact.day, harness, fact.via).sessions += 1;
      if (fact.version !== undefined) {
        sum.version({ harness, day: fact.day, version: fact.version });
      }
      return;
    case "tokens": {
      const cell = sum.session(fact.day, harness, fact.via);
      cell.fixedTokens += fact.tokens;
      cell.measured += 1;
      if (
        sum.queries === "all" &&
        fact.threadId !== undefined &&
        fact.at !== undefined &&
        fact.project !== undefined
      ) {
        const { day, via, project, at, tokens } = fact;
        sum.first({ day, harness, via, project, id: fact.threadId, at, tokens });
      }
      return;
    }
    case "window":
      sum.window({ harness, day: fact.day, tokens: fact.tokens });
      return;
    case "listed": {
      if (fact.item.startsWith("skill:")) sum.listedSkill(fact.day, fact.item);
      const cell = sum.cell(fact.day, harness, fact.via, fact.item);
      cell.sessions += 1;
      cell.chars += fact.chars;
      if (fact.bare) cell.bare += 1;
      return;
    }
    case "used": {
      const cell = sum.cell(fact.day, harness, fact.via, fact.item);
      if (fact.by === "model") cell.byModel += 1;
      else cell.byUser += 1;
      return;
    }
    case "usage-session":
      sum.usageSession(fact.day, harness, fact.via, fact.project, fact.thread).sessions += 1;
      return;
    case "compaction": {
      const cell = sum.usageSession(fact.day, harness, fact.via, fact.project, fact.thread);
      cell.compactions += 1;
      if (fact.first) cell.compacted += 1;
      if (fact.manual) cell.manualCompactions += 1;
      if (sum.queries === "all" && fact.threadId !== undefined && sum.keepUsage(fact.day)) {
        const { day, threadId: id, thread, agent } = fact;
        sum.addThreadCompactions(
          { day, harness, id, thread, ...(agent === undefined ? {} : { agent }) },
          { compactions: 1, manual: fact.manual ? 1 : 0 },
        );
      }
      return;
    }
    case "usage-spoke": {
      const cell = sum.usageSession(fact.day, harness, fact.via, fact.project, fact.thread);
      cell.spoke = (cell.spoke ?? 0) + 1;
      return;
    }
    case "usage-yelled": {
      const cell = sum.usageSession(fact.day, harness, fact.via, fact.project, fact.thread);
      cell.yelled = (cell.yelled ?? 0) + 1;
      return;
    }
    case "usage-tokens":
      addUsageTokens(sum, harness, fact);
      return;
    case "usage-turn": {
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
      const cell = sum.usageHour(fact.day, harness, fact.thread, fact.hour);
      cell.requests += fact.requests ?? 0;
      cell.turns += fact.turns ?? 0;
      if (fact.activeSeconds) cell.activeSeconds = (cell.activeSeconds ?? 0) + fact.activeSeconds;
      return;
    }
    case "usage-tool":
      if (sum.queries === "all" && fact.threadId !== undefined && sum.keepUsage(fact.day)) {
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
      if (fact.calls === 0) return;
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
      sum.title({ harness, id: fact.threadId, title: fact.title });
      return;
    case "usage-agent":
      sum.agent({
        harness,
        id: fact.threadId,
        agent: fact.agent,
        ...(fact.agentType === undefined ? {} : { type: fact.agentType }),
        ...(fact.parent === undefined ? {} : { parent: fact.parent }),
      });
      return;
    case "usage-wake": {
      const { day, via, project, kind } = fact;
      sum.addWakes({ day, harness, via, project, id: fact.threadId, kind }, 1);
    }
  }
};
