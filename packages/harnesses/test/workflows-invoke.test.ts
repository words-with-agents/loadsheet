import { expect, it } from "vite-plus/test";
import { analyzeWorkflow, summarizeWorkflows, hostSteps } from "@loadsheet/harnesses/workflows";

it("keeps historical invoke receipts apart from wrapper status and strips account and output", () => {
  const invoke = (output: unknown, tool = "tools.drop.org.private.publish") =>
    hostSteps(
      { toolName: "executor.invoke", input: { tool }, output: JSON.stringify(output) },
      "completed",
    );
  const receipt = { id: "private", version: 2 };
  expect(invoke(receipt)).toEqual([
    {
      server: "drop",
      tool: "publish",
      status: "success",
      clientStatus: "success",
      delivery: "confirmed",
    },
  ]);
  expect(invoke({ uploadUrl: "private" }, "drop.user.private.publish")).toMatchObject([
    { delivery: "pending" },
  ]);
  expect(invoke(receipt, "drop.org.extra.private.publish")).toEqual([]);
  expect(invoke({ isError: true })).toMatchObject([{ status: "failure", clientStatus: "success" }]);
  expect(invoke({ message: "private" })).toMatchObject([
    { status: "unknown", clientStatus: "success" },
  ]);
});

it("counts a historical invoke with a missing or empty result as an unknown attempt", () => {
  for (const output of [undefined, {}, "{}", "", "unparseable"]) {
    const steps = hostSteps(
      { toolName: "executor.invoke", input: { tool: "drop.org.private.publish" }, output },
      "completed",
    );
    expect(steps).toEqual([
      { server: "drop", tool: "publish", status: "unknown", clientStatus: "success" },
    ]);
    const run = analyzeWorkflow({
      source: "invoke",
      at: Date.UTC(2026, 0, 2),
      runId: "run",
      hash: (text) => text,
      trusted: (server, tool) => server === "drop" && tool === "publish",
      steps,
    });
    expect(summarizeWorkflows([run])).toMatchObject([
      { attempts: 1, unknown: 1, failures: 0, confirmed: 0, pending: 0 },
    ]);
  }
});
