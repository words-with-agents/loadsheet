import { knownServer } from "../claude-code-transcripts/records.ts";
import { jsonRecord, looksLikeJsonObject, recordOf, stringOf } from "../json.ts";
import type { Status, Step } from "../workflows.ts";

const DROP_SERVER = /(?:^|-)drop$/u;

const object = (value: unknown) =>
  typeof value === "string" ? jsonRecord(value) : recordOf(value);

const failed = (result: unknown) =>
  recordOf(result)?.isError === true || recordOf(result)?.is_error === true;

const isExecutorRun = (step: Pick<Step, "server" | "tool">): boolean =>
  step.server === "executor" &&
  (step.tool === "call" || step.tool === "execute" || step.tool === "resume");

const isDropPublish = (step: Pick<Step, "server" | "tool">): boolean =>
  step.tool === "publish" && DROP_SERVER.test(step.server);

const hasErrorKey = (text: string): boolean =>
  text.includes('"isError"') || text.includes('"is_error"');

const maybeFailed = (value: unknown): boolean =>
  typeof value === "string"
    ? looksLikeJsonObject(value) && hasErrorKey(value) && failed(jsonRecord(value))
    : failed(value);

const toolResultFailed = (
  toolUseResult: unknown,
  hasSoleResult: boolean,
  content: unknown,
): boolean => {
  if (hasSoleResult) {
    if (typeof toolUseResult === "string") {
      if (looksLikeJsonObject(toolUseResult)) {
        if (hasErrorKey(toolUseResult)) {
          const parsed = jsonRecord(toolUseResult);
          if (parsed !== undefined) return failed(parsed);
        } else {
          if (!maybeFailed(content)) return false;
          return jsonRecord(toolUseResult) === undefined;
        }
      }
    } else {
      const record = recordOf(toolUseResult);
      if (record !== undefined) return failed(record);
    }
  }
  return maybeFailed(content);
};

export const deliveryOf = (step: Step, result = step.output): Step["delivery"] => {
  if (step.status !== "success" || !isDropPublish(step)) return;
  if (step.delivery === "confirmed" || step.delivery === "pending") return step.delivery;
  const output = recordOf(result);
  if (!output || failed(output) || output.error) return;
  const data = recordOf(output.structuredContent) ?? output;
  if (
    data.uploadUrl ||
    (Array.isArray(data.images) && data.images.some((image) => recordOf(image)?.uploadUrl))
  )
    return "pending";
  if (
    typeof data.id === "string" &&
    data.id &&
    typeof data.version === "number" &&
    Number.isSafeInteger(data.version) &&
    data.version > 0
  )
    return "confirmed";
};

// Keep only the delivery state. Tool results never leave the adapter.
const evidence = (step: Step, output: unknown): Step => {
  const delivery = deliveryOf(step, output);
  if (delivery) step.delivery = delivery;
  return step;
};

const outcome = (status: unknown, result: unknown): Status => {
  if (status === "failed" || failed(result)) return "failure";
  return status === "completed" ? "success" : "unknown";
};

export const isAsciiAlphanumeric = (code: number) =>
  (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);

const mcp = (name: unknown, servers?: ReadonlySet<string>) => {
  if (typeof name !== "string" || !name.startsWith("mcp__")) return;
  const known = servers && knownServer(name, undefined, servers);
  if (known) return { server: known, tool: name.slice(7 + known.length) };
  // Match mcpServer's first separator after 1–128 server characters.
  const end = Math.min(name.length - 3, 5 + 128);
  for (let i = 5; i <= end; i++) {
    const code = name.charCodeAt(i);
    if (i > 5 && code === 95 && name.charCodeAt(i + 1) === 95) {
      const first = name.charCodeAt(i + 2);
      if (first === 10 || first === 13 || first === 0x2028 || first === 0x2029) return;
      return { server: name.slice(5, i), tool: name.slice(i + 2) };
    }
    if (!isAsciiAlphanumeric(code) && code !== 95 && code !== 45) return;
  }
};

const pathOf = (name: unknown) => stringOf(name)?.replace(/^tools\./u, "");

const executorSteps = (output: unknown): Step[] => {
  const result = object(output);
  const data = recordOf(result?.structuredContent) ?? object(result?.content) ?? result;
  const execution = recordOf(data?.execution) ?? data;
  const calls = execution?.toolCalls;
  if (!Array.isArray(calls)) return [];
  // The return value belongs to the whole batch. Bind a receipt only on an unambiguous match.
  const values = Array.isArray(execution?.value) ? execution.value : [execution?.value];
  const receipt = calls.length === 1 && values.length === 1 ? recordOf(values[0]) : undefined;
  const steps: Step[] = [];
  for (const raw of calls) {
    const call = recordOf(raw);
    const path = pathOf(call?.name);
    if (!call || !path) continue;
    const split = path.indexOf(".");
    if (split <= 0) continue;
    const status = call.outcome;
    const step: Step = {
      server: path.slice(0, split),
      tool: path.slice(split + 1),
      status: status === "success" || status === "failure" ? status : "unknown",
    };
    if (typeof call.durationMs === "number") step.durationMs = call.durationMs;
    if (receipt && !receipt.error && pathOf(receipt.path) === path) evidence(step, receipt.value);
    steps.push(step);
  }
  return steps;
};

/** One host dynamic_tool payload and its projection status. Never interpret submitted code. */
export const hostSteps = (payload: unknown, status?: string): Step[] => {
  const item = recordOf(payload);
  const name = stringOf(item?.toolName);
  if (!name) return [];
  if (name === "executor.invoke" || name === "mcp__executor__invoke") {
    const route = pathOf(object(item?.input)?.tool);
    const match = route && /^([\w-]+)\.(?:user|org)\.[\w-]+\.([\w-]+)$/u.exec(route);
    if (!match) return [];
    const output = object(item?.output);
    const step: Step = {
      server: match[1]!,
      tool: match[2]!,
      status: "success",
      clientStatus: outcome(status, undefined),
    };
    evidence(step, output);
    if (failed(output)) step.status = "failure";
    else if (!step.delivery && output?.isError !== false && output?.is_error !== false)
      step.status = "unknown";
    return [step];
  }
  const target = mcp(name);
  if (!target && !/^executor\.(call|execute|resume)$/u.test(name)) return [];
  const stepTarget = target ?? { server: "executor", tool: name.slice("executor.".length) };
  if (
    stepTarget.server === "everyplace" ||
    (stepTarget.server === "executor" && !isExecutorRun(stepTarget))
  ) {
    return [];
  }
  if (isExecutorRun(stepTarget)) return executorSteps(item?.output);
  if (status !== "failed" && isDropPublish(stepTarget)) {
    const output = object(item?.output);
    return [evidence({ ...stepTarget, status: outcome(status, output) }, output)];
  }
  return [
    {
      ...stepTarget,
      status:
        status === "failed" || maybeFailed(item?.output)
          ? "failure"
          : status === "completed"
            ? "success"
            : "unknown",
    },
  ];
};

const duration = (value: unknown) => {
  if (typeof value === "number") return value;
  const time = recordOf(value);
  if (typeof time?.secs === "number" && typeof time.nanos === "number")
    return time.secs * 1000 + time.nanos / 1e6;
};

/**
 * Parsed Claude Code or Codex records for one turn, in transcript order. Call ids join results
 * in memory. The optional server set disambiguates flat Codex names. Treat the intermediate
 * steps as private until passed to analyzeWorkflow.
 */
export const sessionSteps = (records: Iterable<unknown>, servers?: ReadonlySet<string>): Step[] => {
  const calls = new Map<string | number, Step>();
  const outputs = new Map<Step, unknown>();
  const begin = (id: unknown, target?: Pick<Step, "server" | "tool">) => {
    if (!target) return;
    const key = stringOf(id) || calls.size;
    if (!calls.has(key))
      calls.set(key, { server: target.server, tool: target.tool, status: "unknown" });
  };
  for (const raw of records) {
    const line = recordOf(raw);
    if (!line || line.forkedFrom) continue;
    if (line.type === "assistant" || line.type === "user") {
      const blocks = recordOf(line.message)?.content;
      if (!Array.isArray(blocks)) continue;
      const assistant = line.type === "assistant";
      for (let i = 0; i < blocks.length; i++) {
        const block = recordOf(blocks[i]);
        if (assistant) {
          if (block?.type === "tool_use") {
            const target = mcp(block.name);
            if (target) begin(block.id, target);
          }
          continue;
        }
        if (block?.type !== "tool_result") continue;
        const call = calls.get(stringOf(block.tool_use_id) ?? "");
        if (!call) continue;
        if (call.server === "everyplace" || (call.server === "executor" && !isExecutorRun(call))) {
          continue;
        }
        if (isExecutorRun(call) || (block.is_error !== true && isDropPublish(call))) {
          const soleResult = blocks.length === 1 ? object(line.toolUseResult) : undefined;
          const output = soleResult ?? object(block.content);
          outputs.set(call, output);
          call.status = block.is_error === true ? "failure" : outcome("completed", output);
          continue;
        }
        if (outputs.size) outputs.delete(call);
        if (block.is_error === true) {
          call.status = "failure";
          continue;
        }
        call.status = toolResultFailed(line.toolUseResult, blocks.length === 1, block.content)
          ? "failure"
          : "success";
      }
      continue;
    }
    const p = recordOf(line.payload);
    if (!p) continue;
    if (line.type === "response_item" && p.type === "function_call") {
      const ns = stringOf(p.namespace);
      begin(
        p.call_id,
        ns?.startsWith("mcp__") && typeof p.name === "string"
          ? { server: ns.slice(5), tool: p.name }
          : mcp(p.name, servers),
      );
      continue;
    }
    if (line.type !== "event_msg") continue;
    const paged = p.type === "item_completed";
    const item = recordOf(paged ? p.item : p.invocation);
    if (
      paged
        ? item?.type !== "McpToolCall"
        : p.type !== "mcp_tool_call_begin" && p.type !== "mcp_tool_call_end"
    )
      continue;
    if (typeof item?.server !== "string" || typeof item.tool !== "string") continue;
    const id = stringOf(paged ? item.id : p.call_id) || calls.size;
    const target = { server: item.server, tool: item.tool };
    if (p.type === "mcp_tool_call_begin") {
      const call = calls.get(id);
      if (call) Object.assign(call, target);
      else begin(id, target);
      continue;
    }
    const result = recordOf(p.result);
    const output = paged ? item.result : result?.Ok;
    const transport = !paged && result && "Err" in result;
    const state = paged ? item.status : output !== undefined ? "completed" : undefined;
    const step: Step = {
      ...target,
      durationMs: duration(paged ? item.duration : p.duration),
      status: transport ? "failure" : outcome(state, output),
      ...(transport ? { errorClass: "transport" } : {}),
    };
    const previous = calls.get(id);
    if (previous) outputs.delete(previous);
    calls.set(id, step);
    if (output !== undefined) outputs.set(step, output);
  }
  const steps: Step[] = [];
  for (const step of calls.values()) {
    if (step.server === "executor") {
      if (isExecutorRun(step)) {
        for (const inner of executorSteps(outputs.get(step))) steps.push(inner);
      }
    } else if (step.server !== "everyplace") {
      if (isDropPublish(step)) evidence(step, outputs.get(step));
      steps.push(step);
    }
  }
  return steps;
};
