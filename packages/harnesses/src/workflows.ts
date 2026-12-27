import { deliveryOf, isAsciiAlphanumeric } from "./workflows/steps.ts";
import { utcDay } from "./store-facts.ts";

export type Source = "host" | "executor" | "invoke" | "claude" | "codex" | "gateway";
export type Intent = "read" | "publish" | "comment" | "search" | "cleanup" | "other" | "unknown";
export type Actor = "user" | "agent" | "automation" | "unknown";
export type Status = "success" | "failure" | "unknown" | "skipped" | "empty";

/** One observed action. An unresolved target must still pass the caller's catalog check. */
export interface Step {
  id?: string;
  server: string;
  tool: string;
  status: Status;
  clientStatus?: Status;
  errorClass?: "tool" | "transport";
  durationMs?: number;
  output?: unknown;
  delivery?: "pending" | "confirmed";
}

export interface Input {
  source: Source;
  /** When the request began, in epoch milliseconds. */
  at: number;
  /** Include the thread in this id. Omit it if a reliable run is unavailable. */
  runId?: string;
  /** A unique event id for an observation with no run. */
  eventId?: string;
  /** A keyed hash specific to the caller's workspace. */
  hash: (text: string) => string;
  /** Verify both names against an independent catalog. */
  trusted: (server: string, tool: string) => boolean;
  /** In dispatch order, with results attached. */
  steps: readonly Step[];
  /** A human request, never a transcript or tool input. */
  prompt?: string;
  actor?: Actor;
  intent?: Intent;
}

interface Attempt extends Omit<Step, "id" | "output"> {
  key: string;
}

export interface Run {
  key: string;
  day: string;
  source: Source;
  intent: Intent;
  actor: Actor;
  attributed: boolean;
  intentSource: "caller" | "prompt" | "unknown";
  attempts: Attempt[];
}

export interface Row extends Pick<Run, "source" | "intent" | "actor"> {
  server: string;
  tool: string;
  runs: number;
  attempts: number;
  failures: number;
  failedRuns: number;
  recoveredRuns: number;
  unknown: number;
  skipped: number;
  repeatedRuns: number;
  confirmed: number;
  pending: number;
  unattributed: number;
  emptySearches: number;
  toolErrors: number;
  transportErrors: number;
  durationMs: number;
}

const cues: [Intent, RegExp][] = [
  ["read", /\b(read|open|lee|leer|abre|abrir)\b/iu],
  ["publish", /\b(publish|upload|publica|publicar|sube|subir)\b/iu],
  ["comment", /\b(comment|reply|responde|responder|comenta|comentar)\b/iu],
  ["search", /\b(search|find|busca|buscar|encuentra|encontrar)\b/iu],
  ["cleanup", /\b(clean up|free space|limpia|limpiar|libera espacio|liberar espacio)\b/iu],
];

const intentOf = (prompt: string): Intent => {
  if (/\b(no|not|never|don't|nunca|sin)\b/iu.test(prompt)) return "unknown";
  const matches = cues.filter(([, cue]) => cue.test(prompt));
  return matches.length === 1 ? matches[0]![0] : "unknown";
};

// The kit's tool label alphabet, with an alphanumeric first character.
const validName = (name: string) => {
  if (!name.length || name.length > 64 || !isAsciiAlphanumeric(name.charCodeAt(0))) return false;
  for (let i = 1; i < name.length; i++) {
    const code = name.charCodeAt(i);
    if (!isAsciiAlphanumeric(code) && code !== 95 && code !== 46 && code !== 58 && code !== 45)
      return false;
  }
  return true;
};

/** Project one request into local evidence, without retaining its prompt, raw ids or results. */
export const analyzeWorkflow = (input: Input): Run => {
  const { source, at, runId, eventId, hash, trusted, steps, prompt } = input;
  const day = utcDay(at);
  if (!day || (!runId && !eventId)) throw new Error("Provide a start time and a run or event id.");
  const key = hash(JSON.stringify([source, runId ? "run" : "event", runId || eventId]));
  const keyPrefix = `[${JSON.stringify(key)},`;
  const attempts = new Map<string, Attempt>();
  for (let index = 0; index < steps.length; index++) {
    const step = steps[index]!;
    const { server, tool, status, durationMs, clientStatus } = step;
    const known = validName(server) && validName(tool) && trusted(server, tool);
    const attempt: Attempt = {
      key: hash(`${keyPrefix}${step.id ? JSON.stringify(step.id) : index}]`),
      server: known ? server : "unknown",
      tool: known ? tool : "unknown",
      status,
    };
    if (clientStatus) attempt.clientStatus = clientStatus;
    if (status === "failure") attempt.errorClass = step.errorClass ?? "tool";
    if (typeof durationMs === "number" && durationMs >= 0 && durationMs < 86_400_000)
      attempt.durationMs = Math.round(durationMs);
    const delivery = known && deliveryOf(step);
    if (delivery) attempt.delivery = delivery;
    attempts.set(attempt.key, attempt);
  }
  const intent = input.intent ?? intentOf(prompt ?? "");
  return {
    key,
    day,
    source,
    attributed: Boolean(runId),
    intent,
    intentSource: input.intent ? "caller" : intent === "unknown" ? "unknown" : "prompt",
    actor: input.actor ?? (prompt?.trim() ? "user" : "unknown"),
    attempts: [...attempts.values()],
  };
};

/** Aggregate complete run snapshots. A later snapshot of the same key replaces the earlier one. */
export const summarizeWorkflows = (runs: readonly Run[]): Row[] => {
  const rows = new Map<string, Row>();
  for (const run of new Map(runs.map((run) => [run.key, run])).values()) {
    const { source, intent, actor, attributed } = run;
    const groups = Map.groupBy(run.attempts, (step) => `${step.server}/${step.tool}`);
    if (!groups.size) groups.set("unknown/unknown", []);
    for (const [group, steps] of groups) {
      const { server = "unknown", tool = "unknown" } = steps[0] ?? {};
      const key = [source, intent, actor, group].join("/");
      const row = rows.get(key) ?? {
        source,
        intent,
        actor,
        server,
        tool,
        runs: 0,
        attempts: 0,
        failures: 0,
        failedRuns: 0,
        recoveredRuns: 0,
        unknown: 0,
        skipped: 0,
        repeatedRuns: 0,
        confirmed: 0,
        pending: 0,
        unattributed: 0,
        emptySearches: 0,
        toolErrors: 0,
        transportErrors: 0,
        durationMs: 0,
      };
      rows.set(key, row);
      row.runs++;
      if (!attributed) row.unattributed++;
      let calls = 0,
        failed = false,
        recovered = false;
      for (const step of steps) {
        if (step.status === "skipped") {
          row.skipped++;
          continue;
        }
        if (step.status === "empty") {
          row.emptySearches++;
          continue;
        }
        if (
          step.status !== "failure" &&
          source === "gateway" &&
          server === "everyplace" &&
          (tool === "search" || tool === "describe")
        )
          continue;
        row.attempts++;
        calls++;
        row.durationMs += step.durationMs ?? 0;
        if (step.status === "failure") {
          failed = true;
          row.failures++;
          if (step.errorClass === "transport") row.transportErrors++;
          else row.toolErrors++;
        } else if (step.status === "unknown") row.unknown++;
        else {
          if (failed) recovered = true;
          if (step.delivery) row[step.delivery]++;
        }
      }
      if (failed) row.failedRuns++;
      if (attributed && server !== "unknown" && tool !== "unknown" && calls > 1) {
        row.repeatedRuns++;
        if (recovered) row.recoveredRuns++;
      }
    }
  }
  return [...rows.values()];
};

export { sessionSteps, hostSteps } from "./workflows/steps.ts";
