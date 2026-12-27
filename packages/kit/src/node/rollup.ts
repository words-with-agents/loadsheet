// Two-tier scan rollup snapshots (`<harness>.rollup` and `.rollup2`): stores pre-folded Tallies for unchanged old
// transcripts (Tier 1, frozen) and unchanged recent transcripts (Tier 2), so warm scans skip
// opening and folding the full `.cache` file.
//
// Privacy: holds only folded Tallies (same schema as `.cache`), a salted streaming SHA-256 digest
// of each tier's file manifest, hashed fallback dependencies, and a `hasSessions` bitset. No
// unhashed session id, file path, size, timestamp or transcript text is written.
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { LATER } from "./cache-tally-sections.ts";
import type { Day } from "@loadsheet/schema";
import type { Tally } from "../index.ts";
import { isRecord } from "../helpers.ts";
import { Decoder, Malformed, StringTable } from "./cache-table.ts";
import { checkTally, encodeTally, openTally, type EncodedTally } from "./cache-tally.ts";

const MAGIC = "loadsheet-rollup";
const VERSION = 2;
const HEADER_SUM_BYTES = 65;
const HEX32 = /^[\da-f]{32}$/u;
const HEX64 = /^[\da-f]{64}$/u;
const DAY = /^\d{4}-\d{2}-\d{2}$/u;

const sha256 = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

export const rollupSalt = (): string => randomBytes(16).toString("hex");

export const rollupKey = (salt: string, path: string): string => sha256(`${salt}\u0000${path}`);

const rollupPath = (dir: string, harness: string, tier: 1 | 2): string =>
  join(dir, `${harness.replace(/[^\w.-]/gu, "_")}.rollup${tier === 1 ? "" : "2"}`);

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
}

/** Hash the same UTF-8 manifest in batches, never splitting a multibyte character. */
export const manifestDigest = (
  salt: string,
  entries: readonly ManifestEntry[],
  viaOf: (path: string) => string | undefined,
  sidecars: ReadonlyMap<string, { readonly stamp: string }>,
): string => {
  const hash = createHash("sha256").update(salt);
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let used = 0;
  for (const entry of entries) {
    const line = `\u0000${entry.path}\u0001${entry.size}\u0001${entry.mtimeMs}\u0001${entry.ctimeMs}\u0001${viaOf(entry.path) ?? ""}\u0001${sidecars.get(entry.path)?.stamp ?? ""}\n`;
    if (used + line.length * 3 > buffer.length) {
      hash.update(buffer.subarray(0, used));
      used = 0;
      if (line.length * 3 > buffer.length) {
        hash.update(line);
        continue;
      }
    }
    used += buffer.write(line, used);
  }
  return hash.update(buffer.subarray(0, used)).digest("hex");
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

const bitset = (bits: readonly boolean[]): Uint8Array => {
  const bytes = new Uint8Array(Math.ceil(bits.length / 8));
  for (let i = 0; i < bits.length; i += 1) {
    if (bits[i]) bytes[i >> 3]! |= 1 << (i & 7);
  }
  return bytes;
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

export interface RollupData {
  readonly strings: readonly string[];
  readonly tier: RollupTier;
}

export interface RollupFile extends RollupData {
  readonly salt: string;
  readonly checksum: string;
  readonly cacheStamp: string;
  readonly frozenHash?: string;
}

interface RollupTierInput extends Omit<RollupTier, "tally" | "sidecar" | "hasSessions"> {
  readonly hasSessions: readonly boolean[];
  readonly tally: Tally;
  readonly sidecar?: Tally;
}

/** Encode a rebuilt tier once for both the sorted merge and the subsequent save. */
export const encodeTier = (input: RollupTierInput): RollupData => {
  const table = new StringTable();
  return {
    strings: table.strings,
    tier: {
      ...input,
      hasSessions: bitset(input.hasSessions),
      tally: openTally(encodeTally(input.tally, table)),
      sidecar: input.sidecar && openTally(encodeTally(input.sidecar, table)),
    },
  };
};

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
  for (let i = 0; i < LATER.length; i++) {
    const section = LATER[i]!;
    if (section.metadataKind === kind) return tally[i + 2]!.length / section.fields.length;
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

const readTier = async (
  dir: string,
  harness: string,
  code: string,
  tierNumber: 1 | 2,
): Promise<RollupFile | undefined> => {
  const bytes = await readFile(rollupPath(dir, harness, tierNumber)).catch(() => undefined);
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
    !header.cacheStamp ||
    header.tier !== tierNumber ||
    (header.frozenHash !== undefined &&
      (typeof header.frozenHash !== "string" || !HEX64.test(header.frozenHash)))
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
    const tier = checkTier(body.tier, decoder);
    if (!tier) return undefined;
    return {
      salt: header.salt,
      strings: body.strings,
      tier,
      checksum: headerSum,
      cacheStamp: header.cacheStamp,
      ...(header.frozenHash ? { frozenHash: header.frozenHash } : {}),
    };
  } catch {
    return undefined;
  }
};

/** A recent snapshot made after a successful whole save can vouch for the exact
 * frozen snapshot it reused. Its header checksum covers the frozen body hash too. */
export const readRollup = async (dir: string, harness: string, code: string, whole = true) => {
  const [stamp, frozen, recent] = await Promise.all([
    cacheFileStamp(dir, harness),
    whole ? readTier(dir, harness, code, 1) : undefined,
    readTier(dir, harness, code, 2),
  ]);
  const tier2 = recent?.cacheStamp === stamp ? recent : undefined;
  const tier1 =
    frozen &&
    (!tier2 || tier2.salt === frozen.salt) &&
    (frozen.cacheStamp === stamp || tier2?.frozenHash === frozen.checksum)
      ? frozen
      : undefined;
  const salt = tier1?.salt ?? tier2?.salt;
  return salt ? { salt, tier1, tier2, stamp } : undefined;
};

const writeTier = async (
  dir: string,
  harness: string,
  code: string,
  salt: string,
  cacheStamp: string,
  tierNumber: 1 | 2,
  input: RollupData | undefined,
  frozenHash?: string,
): Promise<void> => {
  const file = rollupPath(dir, harness, tierNumber);
  if (!input) {
    await rm(file, { force: true }).catch(() => undefined);
    return;
  }
  const { tier, strings } = input;
  const bodyBytes = Buffer.from(
    JSON.stringify({
      tier: { ...tier, hasSessions: Buffer.from(tier.hasSessions).toString("base64") },
      strings,
    }),
  );
  const bodyHash = sha256(bodyBytes);
  const prefix = `${MAGIC}\t${JSON.stringify({ v: VERSION, code, salt, tier: tierNumber, bodyHash, cacheStamp, frozenHash })}`;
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

/** Publish independently. A frozen hit needs no encoding, hashing or disk write. */
export const writeRollup = async (
  dir: string,
  harness: string,
  code: string,
  salt: string,
  stamp: string,
  frozen: RollupData | RollupFile | undefined,
  recent: RollupData | undefined,
): Promise<void> => {
  const hit = frozen && "checksum" in frozen ? frozen : undefined;
  await Promise.all([
    hit ? undefined : writeTier(dir, harness, code, salt, stamp, 1, frozen),
    writeTier(dir, harness, code, salt, stamp, 2, recent, hit?.checksum),
  ]);
};
