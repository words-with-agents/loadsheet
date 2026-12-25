import { gunzipSync } from "node:zlib";
import type { RunResult } from "fleethosts";
import { parseScan, ScanSchema, type Machine, type Scan } from "@loadsheet/schema";
import { fieldsOf } from "./common.ts";

/**
 * Why a host gave no Scan. Only these phrases reach the Report: what a host prints, other than a
 * Scan that validates, can carry text or paths.
 */
type Unread = "offline" | "timed out" | "loadsheet failed there" | "sent no Scan";

/**
 * `value`, which validated against the valibot `schema`, with only the keys the schema names.
 * parseScan keeps keys it does not know, and the Report copies some objects whole, so a key another
 * build added would reach it.
 */
const known = (schema: unknown, value: unknown): unknown => {
  const shape = fieldsOf(schema);
  if (value === null || typeof value !== "object" || !shape) return value;
  const { type, item, items, wrapped } = shape;
  const entries = fieldsOf(shape.entries);
  if (entries)
    return Object.fromEntries(
      Object.entries(entries)
        .filter(([key]) => Reflect.get(value, key) !== undefined)
        .map(([key, entry]) => [key, known(entry, Reflect.get(value, key))]),
    );
  if (type === "record" && shape.value)
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, known(shape.value, entry)]),
    );
  if (Array.isArray(value) && item) return value.map((entry) => known(item, entry));
  if (Array.isArray(value) && Array.isArray(items))
    return value.map((entry, index) => known(items[index], entry));
  if (wrapped) return known(wrapped, value);
  throw new Error(`known: no rule for a ${String(type)} schema`);
};

/**
 * A host's Scan, or why there is none; nothing else of what it printed.
 * @internal
 */
export const scanOf = (result: RunResult): Scan | Unread => {
  if (!result.reachable) return "offline";
  if (result.exitCode === undefined)
    return result.error?.startsWith("timed out") ? "timed out" : "offline";
  if (result.exitCode !== 0) return "loadsheet failed there";
  // The end of an output that was cut is not what the host printed, even when it reads as a Scan.
  if (result.truncated) return "sent no Scan";
  try {
    // A host that asked for gzip sends base64; an older loadsheet sends JSON. Inflating stops at the
    // 64 MiB fleethosts keeps of a host's output.
    const text = result.stdout.trimStart();
    const json = text.startsWith("{")
      ? text
      : gunzipSync(Buffer.from(text, "base64"), { maxOutputLength: 64 * 1024 * 1024 }).toString();
    // known only drops keys from what parseScan already returned as a Scan.
    return known(ScanSchema, parseScan(JSON.parse(json))) as Scan;
  } catch {
    return "sent no Scan";
  }
};

const renameScan = (scan: Scan, machine: string): Scan => ({
  ...scan,
  machine,
  coverage: scan.coverage.map((row) => ({ ...row, machine })),
});

/**
 * The Scans and unread machines of a fleet, this machine's Scan first, every machine under a name
 * no other has: buildReport keys Scans by machine, and two hosts may call themselves the same. No
 * machine takes the fleet's name for another host. A Scan whose name is not free goes by its name
 * and the fleet's name for its own host (or `local`), and if that is not free either, by a number
 * after its name.
 */
export const fleetScans = (
  here: Scan,
  results: readonly RunResult[],
): { scans: Scan[]; machines: Machine[] } => {
  const reserved = new Set(results.map(({ host }) => host));
  const taken = new Set<string>();
  const unique = (host: string | undefined, ...names: string[]) => {
    const free = (name: string) => !taken.has(name) && (name === host || !reserved.has(name));
    let name = names.find(free);
    for (let n = 2; name === undefined; n++)
      if (free(`${names[0]} #${n}`)) name = `${names[0]} #${n}`;
    taken.add(name);
    return name;
  };
  const localName = unique(undefined, here.machine, `${here.machine} (local)`);
  const scans = [localName === here.machine ? here : renameScan(here, localName)];
  const machines: Machine[] = [];
  for (const result of results) {
    const scan = scanOf(result);
    if (typeof scan === "string") {
      machines.push({ name: unique(result.host, result.host), reachable: false, error: scan });
      continue;
    }
    const machine = unique(result.host, scan.machine, `${scan.machine} (${result.host})`);
    scans.push(renameScan(scan, machine));
  }
  return { scans, machines };
};
