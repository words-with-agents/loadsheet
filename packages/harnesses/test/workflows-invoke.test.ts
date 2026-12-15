import { expect, it } from "vite-plus/test";
import { t3Steps } from "@loadsheet/harnesses/workflows";

it("keeps historical invoke receipts apart from wrapper status and strips account and output", () => {
  const invoke = (output: unknown, tool = "tools.drop.org.private.publish") =>
    t3Steps(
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
  expect(invoke(undefined)).toEqual([]);
  expect(invoke(receipt, "drop.org.extra.private.publish")).toEqual([]);
  expect(invoke({ isError: true })).toMatchObject([{ status: "failure", clientStatus: "success" }]);
  expect(invoke({ message: "private" })).toMatchObject([
    { status: "unknown", clientStatus: "success" },
  ]);
});
