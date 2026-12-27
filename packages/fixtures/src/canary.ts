import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { CANARY, CANARY_FILL } from "./sanitize.ts";

const IDENT = /^[A-Za-z_$][\w$]*$/;

function formatPath(path: readonly (string | number)[]): string {
  let out = "$";
  for (let i = 0; i < path.length; i += 1) {
    const segment = path[i]!;
    out +=
      typeof segment === "number"
        ? `[${segment}]`
        : IDENT.test(segment)
          ? `.${segment}`
          : `[${JSON.stringify(segment)}]`;
  }
  return out;
}

const needlesFor = (forbidden: readonly string[]) =>
  [CANARY, CANARY_FILL, ...forbidden].filter((needle) => needle !== "");

const leaks = (text: string, needles: readonly string[]): boolean => {
  for (let i = 0; i < needles.length; i += 1) {
    if (text.includes(needles[i]!)) return true;
  }
  return false;
};

const hasCanaryInParsed = (node: unknown, needles: readonly string[]): boolean => {
  if (typeof node === "string") return leaks(node, needles);
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      if (hasCanaryInParsed(node[i], needles)) return true;
    }
    return false;
  }
  if (typeof node === "object" && node !== null) {
    const keys = Object.keys(node);
    const record = node as Record<string, unknown>;
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i]!;
      if (leaks(key, needles) || hasCanaryInParsed(record[key], needles)) return true;
    }
  }
  return false;
};

const parsedLeak = (text: string, needles: readonly string[]): boolean => {
  if (!text.includes("\\")) return false;
  try {
    return hasCanaryInParsed(JSON.parse(text), needles);
  } catch {
    // Fall back to line-by-line JSON (JSONL), skipping lines with no escapes.
  }
  let lineStart = 0;
  while (lineStart <= text.length) {
    const slash = text.indexOf("\\", lineStart);
    if (slash === -1) return false;
    const nl = text.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? text.length : nl;
    if (slash < lineEnd) {
      try {
        if (hasCanaryInParsed(JSON.parse(text.slice(lineStart, lineEnd)), needles)) return true;
      } catch {
        // Not a JSON line.
      }
    }
    if (nl === -1) break;
    lineStart = nl + 1;
  }
  return false;
};

/**
 * JSON paths (`$.a[0].b`) of every string or object key that contains the canary, canary text
 * or one of `forbidden`. A key that leaks is reported at the path of its value.
 */
export function findCanary(value: unknown, forbidden: readonly string[] = []): string[] {
  const needles = needlesFor(forbidden);
  const found: string[] = [];
  const path: (string | number)[] = [];
  const walk = (node: unknown): void => {
    if (typeof node === "string") {
      if (leaks(node, needles)) found.push(formatPath(path));
    } else if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        path.push(i);
        walk(node[i]);
        path.pop();
      }
    } else if (typeof node === "object" && node !== null) {
      const keys = Object.keys(node);
      const record = node as Record<string, unknown>;
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i]!;
        path.push(key);
        if (leaks(key, needles)) found.push(formatPath(path));
        walk(record[key]);
        path.pop();
      }
    }
  };
  walk(value);
  return found;
}

/**
 * Files under `dir`, relative to it, whose name or bytes contain the canary, canary text or one
 * of `forbidden`, raw or JSON-escaped. The file and each of its lines are checked once more as
 * parsed JSON, so text hidden behind a `\u` escape is found too.
 */
export async function findCanaryInDir(
  dir: string,
  forbidden: readonly string[] = [],
): Promise<string[]> {
  const needles = needlesFor(forbidden);
  const variants = [
    ...new Set(needles.flatMap((needle) => [needle, JSON.stringify(needle).slice(1, -1)])),
  ];
  const entries = await NodeFSP.readdir(dir, { recursive: true, withFileTypes: true });
  const files: { full: string; relative: string }[] = [];
  const found: string[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (!entry.isFile()) continue;
    const full = NodePath.join(entry.parentPath, entry.name);
    const relative = NodePath.relative(dir, full);
    if (leaks(relative, variants)) found.push(relative);
    else files.push({ full, relative });
  }
  for (let i = 0; i < files.length; i += 32) {
    const batch = await Promise.all(
      files.slice(i, i + 32).map(async ({ full, relative }) => {
        const text = await NodeFSP.readFile(full, "utf8");
        return leaks(text, variants) || parsedLeak(text, needles) ? relative : undefined;
      }),
    );
    for (let j = 0; j < batch.length; j += 1) {
      const match = batch[j];
      if (match !== undefined) found.push(match);
    }
  }
  return found.sort();
}
