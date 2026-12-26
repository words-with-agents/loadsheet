// Two-tier scan rollup snapshot (`<harness>.rollup`): stores pre-folded Tallies for unchanged old
// transcripts (Tier 1, frozen) and unchanged recent transcripts (Tier 2), so warm scans skip
// opening and folding the full `.cache` file.
//
// Privacy: holds only folded Tallies (same schema as `.cache`), a salted streaming SHA-256 digest
// of each tier's file manifest, hashed fallback dependencies, and a `hasSessions` bitset. No
// unhashed session id, file path, size, timestamp or transcript text is written.
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Day } from "@loadsheet/schema";
import type { Tally } from "../index.ts";
import { isRecord } from "../helpers.ts";
import { Decoder, Malformed, StringTable } from "./cache-table.ts";
import { checkTally, encodeTally, retableTally, type EncodedTally } from "./cache-tally.ts";

const MAGIC = "loadsheet-rollup";
const VERSION = 1;
const HEADER_SUM_BYTES = 65;
const HEX32 = /^[\da-f]{32}$/u;
const HEX64 = /^[\da-f]{64}$/u;
const DAY = /^\d{4}-\d{2}-\d{2}$/u;

const sha256 = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

export const rollupSalt = (): string => randomBytes(16).toString("hex");

export const rollupKey = (salt: string, path: string): string => sha256(`${salt}\u0000${path}`);

const rollupPath = (dir: string, harness: string): string =>
  join(dir, `${harness.replace(/[^\w.-]/gu, "_")}.rollup`);

const cacheFilePath = (dir: string, harness: string): string =>
  join(dir, `${harness.replace(/[^\w.-]/gu, "_")}.cache`);

/** Stat stamp `[ino, size, mtimeMs]` of `<harness>.cache`, or `""` when absent. */
const cacheFileStamp = async (dir: string, harness: string): Promise<string> => {
  const info = await stat(cacheFilePath(dir, harness)).catch(() => undefined);
  return info ? `${info.ino}:${info.size}:${info.mtimeMs}` : "";
};

interface ManifestEntry {
  readonly path: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
  readonly via: string | undefined;
  readonly sidecarStamp: string;
}

/** Single streaming SHA-256 over a tier's ordered file manifest, salted with `salt`. */
export const manifestDigest = (salt: string, entries: readonly ManifestEntry[]): string => {
  const hash = createHash("sha256");
  hash.update(salt);
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    hash.update(
      `\u0000${entry.path}\u0001${entry.size}\u0001${entry.mtimeMs}\u0001${entry.ctimeMs}\u0001${entry.via ?? ""}\u0001${entry.sidecarStamp}\n`,
    );
  }
  return hash.digest("hex");
};

/** Single streaming SHA-256 over a tier's sorted external parent stamps, or `""` when none. */
export const externalParentsDigest = (
  salt: string,
  entries: readonly (readonly [path: string, stamp: string])[],
): string => {
  if (entries.length === 0) return "";
  const sorted = [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const hash = createHash("sha256");
  hash.update(salt);
  for (const [path, stamp] of sorted) hash.update(`\u0000${path}\u0001${stamp}\n`);
  return hash.digest("hex");
};

/** SHA-256 of sorted `[threadHash, via]` pairs for `drivenByThread`, or `""` when empty. */
export const drivenByThreadDigest = (drivenByThread: ReadonlyMap<string, string>): string => {
  if (drivenByThread.size === 0) return "";
  const sorted = [...drivenByThread].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const hash = createHash("sha256");
  for (const [id, via] of sorted) hash.update(`${id}\u0000${via}\n`);
  return hash.digest("hex");
};

const encodeBitset = (bits: readonly boolean[] | Uint8Array): string => {
  if (bits instanceof Uint8Array) return Buffer.from(bits).toString("base64");
  const bytes = new Uint8Array(Math.ceil(bits.length / 8));
  for (let i = 0; i < bits.length; i += 1) {
    if (bits[i]) bytes[i >> 3]! |= 1 << (i & 7);
  }
  return Buffer.from(bytes).toString("base64");
};

export const bitAt = (bytes: Uint8Array, index: number): boolean =>
  ((bytes[index >> 3]! >> (index & 7)) & 1) === 1;

export interface RollupTier {
  readonly queries: "none" | "rules";
  readonly window: readonly [Day, Day];
  readonly usageWindow: readonly [Day, Day];
  readonly activityFloor: number | null;
  readonly drivenByThreadHash: string | null;
  readonly fileCount: number;
  readonly manifestHash: string;
  readonly skippedKeys: readonly string[];
  readonly externalParentsHash: string;
  readonly fallbackDeps: readonly (readonly [string, boolean])[];
  readonly hasSessions: Uint8Array;
  readonly tally: EncodedTally;
  readonly sidecar: EncodedTally | undefined;
  readonly titleOrders: readonly number[];
  readonly agentOrders: readonly number[];
  readonly openerOrders: readonly number[];
}

interface RollupSnapshot {
  readonly salt: string;
  readonly strings: readonly string[];
  readonly tier1: RollupTier | undefined;
  readonly tier2: RollupTier | undefined;
}

export interface RollupTierInput {
  readonly queries: "none" | "rules";
  readonly window: readonly [Day, Day];
  readonly usageWindow: readonly [Day, Day];
  readonly activityFloor: number | null;
  readonly drivenByThreadHash: string | null;
  readonly fileCount: number;
  readonly manifestHash: string;
  readonly skippedKeys: readonly string[];
  readonly externalParentsHash: string;
  readonly fallbackDeps: readonly (readonly [string, boolean])[];
  readonly hasSessions: readonly boolean[] | Uint8Array;
  readonly tally: Tally | { readonly encoded: EncodedTally; readonly strings: readonly string[] };
  readonly sidecar?:
    | Tally
    | { readonly encoded: EncodedTally; readonly strings: readonly string[] };
  readonly titleOrders: readonly number[];
  readonly agentOrders: readonly number[];
  readonly openerOrders: readonly number[];
}

const isDayTuple = (raw: unknown): raw is readonly [Day, Day] =>
  Array.isArray(raw) &&
  raw.length === 2 &&
  typeof raw[0] === "string" &&
  typeof raw[1] === "string" &&
  DAY.test(raw[0]) &&
  DAY.test(raw[1]);

const checkOrders = (raw: unknown, expectedLength: number, maxOrder: number): number[] => {
  if (!Array.isArray(raw) || raw.length !== expectedLength) throw new Malformed();
  for (let i = 0; i < raw.length; i += 1) {
    const value = raw[i];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > maxOrder)
      throw new Malformed();
  }
  return raw as number[];
};

const metadataCount = (tally: EncodedTally, kind: "titles" | "agents" | "openers"): number => {
  for (const part of tally.later) {
    if (part.section.metadataKind === kind) return part.flat.length / part.section.fields.length;
  }
  return 0;
};

const checkTier = (raw: unknown, decoder: Decoder): RollupTier | undefined => {
  if (raw === null || raw === undefined) return undefined;
  if (!isRecord(raw)) throw new Malformed();
  const {
    queries,
    window,
    usageWindow,
    activityFloor,
    drivenByThreadHash,
    fileCount,
    manifestHash,
    skippedKeys,
    externalParentsHash,
    fallbackDeps,
    hasSessions,
    tally: rawTally,
    sidecar: rawSidecar,
    titleOrders,
    agentOrders,
    openerOrders,
  } = raw;
  if (queries !== "none" && queries !== "rules") throw new Malformed();
  if (!isDayTuple(window) || !isDayTuple(usageWindow)) throw new Malformed();
  if (
    activityFloor !== null &&
    (typeof activityFloor !== "number" || !Number.isFinite(activityFloor))
  )
    throw new Malformed();
  if (drivenByThreadHash !== null && typeof drivenByThreadHash !== "string") throw new Malformed();
  if (typeof fileCount !== "number" || !Number.isSafeInteger(fileCount) || fileCount < 0)
    throw new Malformed();
  if (typeof manifestHash !== "string" || !HEX64.test(manifestHash)) throw new Malformed();
  if (!Array.isArray(skippedKeys) || !skippedKeys.every((k) => typeof k === "string"))
    throw new Malformed();
  if (typeof externalParentsHash !== "string") throw new Malformed();
  if (
    !Array.isArray(fallbackDeps) ||
    !fallbackDeps.every(
      (dep) =>
        Array.isArray(dep) &&
        dep.length === 2 &&
        typeof dep[0] === "string" &&
        typeof dep[1] === "boolean",
    )
  ) {
    throw new Malformed();
  }
  if (typeof hasSessions !== "string") throw new Malformed();
  const bits = Buffer.from(hasSessions, "base64");
  if (bits.length !== Math.ceil(fileCount / 8)) throw new Malformed();
  const tally = checkTally(rawTally, decoder);
  const sidecar =
    rawSidecar === undefined || rawSidecar === null ? undefined : checkTally(rawSidecar, decoder);
  const checkedTitles = checkOrders(titleOrders, metadataCount(tally, "titles"), fileCount);
  const checkedAgents = checkOrders(agentOrders, metadataCount(tally, "agents"), fileCount);
  const checkedOpeners = checkOrders(openerOrders, metadataCount(tally, "openers"), fileCount);
  return {
    queries,
    window,
    usageWindow,
    activityFloor,
    drivenByThreadHash,
    fileCount,
    manifestHash,
    skippedKeys: skippedKeys,
    externalParentsHash,
    fallbackDeps: fallbackDeps as (readonly [string, boolean])[],
    hasSessions: new Uint8Array(bits.buffer, bits.byteOffset, bits.byteLength),
    tally,
    sidecar,
    titleOrders: checkedTitles,
    agentOrders: checkedAgents,
    openerOrders: checkedOpeners,
  };
};

/**
 * Reads and verifies `<harness>.rollup` in `dir`. Returns `undefined` when missing, written by
 * different code (`codeKey`), out of sync with `<harness>.cache`, or corrupted — callers then
 * fall back cleanly to `.cache`.
 */
export const readRollup = async (
  dir: string,
  harness: string,
  code: string,
): Promise<RollupSnapshot | undefined> => {
  const file = rollupPath(dir, harness);
  const [bytes, currentCacheStamp] = await Promise.all([
    readFile(file).catch(() => undefined),
    cacheFileStamp(dir, harness),
  ]);
  if (!bytes) return undefined;
  const headerEnd = bytes.indexOf(10);
  if (headerEnd < HEADER_SUM_BYTES) return undefined;
  const fields = bytes.toString("utf8", 0, headerEnd).split("\t");
  const [magic, headerJson, headerSum] = fields;
  if (
    fields.length !== 3 ||
    magic !== MAGIC ||
    headerSum !== sha256(bytes.subarray(0, headerEnd - HEADER_SUM_BYTES))
  ) {
    return undefined;
  }
  let header: unknown;
  try {
    header = JSON.parse(headerJson!);
  } catch {
    return undefined;
  }
  if (
    !isRecord(header) ||
    header.v !== VERSION ||
    header.code !== code ||
    typeof header.salt !== "string" ||
    !HEX32.test(header.salt) ||
    typeof header.bodyHash !== "string" ||
    !HEX64.test(header.bodyHash) ||
    typeof header.cacheStamp !== "string" ||
    header.cacheStamp !== currentCacheStamp
  ) {
    return undefined;
  }
  const bodyBytes = bytes.subarray(headerEnd + 1);
  if (sha256(bodyBytes) !== header.bodyHash) return undefined;
  try {
    const body = JSON.parse(bodyBytes.toString("utf8")) as unknown;
    if (
      !isRecord(body) ||
      !Array.isArray(body.strings) ||
      !body.strings.every((s): s is string => typeof s === "string")
    ) {
      return undefined;
    }
    const decoder = new Decoder(body.strings);
    const tier1 = checkTier(body.tier1, decoder);
    const tier2 = checkTier(body.tier2, decoder);
    return { salt: header.salt, strings: body.strings, tier1, tier2 };
  } catch {
    return undefined;
  }
};

const encodeTierTally = (
  input: Tally | { readonly encoded: EncodedTally; readonly strings: readonly string[] },
  table: StringTable,
): unknown[] =>
  "encoded" in input
    ? retableTally(input.encoded, input.strings, table)
    : encodeTally(input, table);

const serializeTier = (tier: RollupTierInput | undefined, table: StringTable) => {
  if (!tier) return null;
  return {
    queries: tier.queries,
    window: tier.window,
    usageWindow: tier.usageWindow,
    activityFloor: tier.activityFloor,
    drivenByThreadHash: tier.drivenByThreadHash,
    fileCount: tier.fileCount,
    manifestHash: tier.manifestHash,
    skippedKeys: tier.skippedKeys,
    externalParentsHash: tier.externalParentsHash,
    fallbackDeps: tier.fallbackDeps,
    hasSessions: encodeBitset(tier.hasSessions),
    tally: encodeTierTally(tier.tally, table),
    ...(tier.sidecar ? { sidecar: encodeTierTally(tier.sidecar, table) } : {}),
    titleOrders: tier.titleOrders,
    agentOrders: tier.agentOrders,
    openerOrders: tier.openerOrders,
  };
};

/** Writes `<harness>.rollup` atomically (0600, temp file + rename). Failures are ignored. */
export const writeRollup = async (
  dir: string,
  harness: string,
  code: string,
  salt: string,
  tier1: RollupTierInput | undefined,
  tier2: RollupTierInput | undefined,
): Promise<void> => {
  const file = rollupPath(dir, harness);
  if (!tier1 && !tier2) {
    await rm(file, { force: true }).catch(() => undefined);
    return;
  }
  const cacheStamp = await cacheFileStamp(dir, harness);
  const table = new StringTable();
  const body = {
    tier1: serializeTier(tier1, table),
    tier2: serializeTier(tier2, table),
    strings: table.strings,
  };
  const bodyBytes = Buffer.from(JSON.stringify(body));
  const bodyHash = sha256(bodyBytes);
  const prefix = `${MAGIC}\t${JSON.stringify({ v: VERSION, code, salt, bodyHash, cacheStamp })}`;
  const headerBytes = Buffer.from(`${prefix}\t${sha256(prefix)}\n`);
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700);
    const handle = await open(temporary, "w", 0o600);
    try {
      await handle.writeFile(Buffer.concat([headerBytes, bodyBytes]));
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } catch {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
};
