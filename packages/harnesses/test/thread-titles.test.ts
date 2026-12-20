import { findCanary } from "@loadsheet/fixtures";
import { foldFacts, threadHash, threadTitle, type Fact } from "@loadsheet/kit";
import { describe, expect, it } from "vite-plus/test";
import { SESSION_ID, prompt, readClaude, readCodex, reply, side } from "./transcript-fixtures.ts";

const titles = (facts: readonly Fact[]) =>
  facts.flatMap((fact) => (fact.type === "usage-title" ? [fact.title] : []));
const threadIds = (facts: readonly Fact[]) =>
  facts.flatMap((fact) => (fact.type === "usage-tokens" ? [fact.threadId] : []));

describe("threadTitle", () => {
  it("collapses whitespace and cuts a long title to 120 characters", () => {
    expect(threadTitle("  Fix\n the   build ")).toBe("Fix the build");
    const long = threadTitle("a".repeat(200))!;
    expect(Array.from(long)).toHaveLength(120);
    expect(long.endsWith("…")).toBe(true);
    expect(threadTitle("   ")).toBeUndefined();
    expect(threadTitle(3)).toBeUndefined();
  });
});

describe("Claude Code thread titles", () => {
  const aiTitle = (title: string) => ({ type: "ai-title", aiTitle: title, sessionId: SESSION_ID });
  const customTitle = (title: string) => ({
    type: "custom-title",
    customTitle: title,
    sessionId: SESSION_ID,
  });

  it("names the thread by the user's title over the one Claude Code wrote", async () => {
    const facts = await readClaude([
      prompt,
      reply("a", "2026-03-02T10:00:05Z"),
      aiTitle("Written title"),
      customTitle("My   title"),
      aiTitle("A later written title"),
    ]);
    expect(titles(facts)).toEqual(["Written title", "My title"]);
    const usage = foldFacts("claude-code", facts).usage!;
    expect(usage.titles).toEqual([
      { harness: "claude-code", id: threadHash(SESSION_ID), title: "My title" },
    ]);
    expect(usage.threads).toEqual([
      {
        day: "2026-03-02",
        harness: "claude-code",
        via: "cli",
        project: "~/work/app",
        id: threadHash(SESSION_ID),
        requests: 1,
        tokens: 15,
      },
    ]);
  });

  it("counts a subagent's requests in its session's thread, and keeps the id hashed", async () => {
    const facts = await readClaude([
      prompt,
      reply("a", "2026-03-02T10:00:05Z"),
      reply("b", "2026-03-02T10:00:09Z", [], side("agent-1")),
    ]);
    expect(threadIds(facts)).toEqual([threadHash(SESSION_ID), threadHash(SESSION_ID)]);
    expect(findCanary(facts, [SESSION_ID, "secret-session"])).toEqual([]);
  });

  it("names no thread from a title line without its session", async () => {
    const facts = await readClaude([{ type: "custom-title", customTitle: "Orphan" }, aiTitle("")]);
    expect(titles(facts)).toEqual([]);
  });
});

describe("Codex thread ids", () => {
  it("keys a session's requests by its hashed id", async () => {
    const facts = await readCodex();
    expect(threadIds(facts)).toEqual([threadHash(SESSION_ID)]);
    expect(findCanary(facts, [SESSION_ID])).toEqual([]);
  });

  it("keys a subagent's requests by its parent's thread", async () => {
    const facts = await readCodex({
      id: "child-id",
      source: { subagent: { thread_spawn: { parent_thread_id: "parent-id" } } },
      thread_source: "subagent",
    });
    expect(threadIds(facts)).toEqual([threadHash("parent-id")]);
  });
});
