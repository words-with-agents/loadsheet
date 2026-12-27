// Three-tier scan rollup snapshots (`<harness>.rollup`, `.rollup2` and `.rollup3`): stores
// pre-folded Tallies for unchanged old transcripts (Tier 1, frozen), recent settled transcripts
// (Tier 2, in-window before today's UTC midnight) and today's hot transcripts (Tier 3), so warm
// scans skip opening `.cache` and busy-day edits only rebuild Tier 3.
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
import { checkTally, encodeTally, openTally, type EncodedTally } from "./cache-tally.ts";
import { LATER } from "./cache-tally-sections.ts";

const MAGIC = "loadsheet-rollup";
const VERSION = 3;
const HEADER_SUM_BYTES = 65;
const HEX32 = /^[\da-f]{32}$/u;
const HEX64 = /^[\da-f]{64}$/u;
const DAY = /^\d{4}-\d{2}-\d{2}$/u;

export type RollupTierNumber = 1 | 2 | 3;

const sha256 = (data: string | Uint8Array): string =>
  createHash("sha256").update(data).digest("hex");

const verifiedDirs = new Set<string>();

/** Ensures `dir` exists with mode 0o700, skipping repeat `mkdir`/`chmod` per process. */
export const ensureDir700 = async (dir: string): Promise<void> => {
  if (verifiedDirs.has(dir)) return;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await stat(dir);
  if ((info.mode & 0o777) !== 0o700) await chmod(dir, 0o700);
  verifiedDirs.add(dir);
};

export const forgetDir700 = (dir: string): void => {
  verifiedDirs.delete(dir);
};

export const rollupSalt = (): string => randomBytes(16).toString("hex");

export const rollupKey = (salt: string, path: string): string => sha256(`${salt}\u0000${path}`);

const rollupPath = (dir: string, harness: string, tier: RollupTierNumber): string =>
  join(dir, `${harness.replace(/[^\w.-]/gu, "_")}.rollup${tier === 1 ? "" : String(tier)}`);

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

/** Validation metadata stored in the signed header so misses skip hashing and parsing the body. */
interface RollupMeta {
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
}

export interface RollupBody {
  readonly strings: readonly string[];
  readonly hasSessions: Uint8Array;
  readonly tally: EncodedTally;
  readonly sidecar: EncodedTally | undefined;
  readonly titleOrders: readonly number[];
  readonly agentOrders: readonly number[];
  readonly openerOrders: readonly number[];
}

export interface RollupData {
  readonly meta: RollupMeta;
  readonly body: RollupBody;
}

type Vouched = Readonly<Partial<Record<RollupTierNumber, string>>>;

export interface RollupHeader {
  readonly tier: RollupTierNumber;
  readonly salt: string;
  readonly checksum: string;
  readonly cacheStamp: string;
  readonly vouched?: Vouched;
  readonly meta: RollupMeta;
  /** Verifies the body SHA-256, parses and validates it lazily; undefined if corrupt. */
  readonly loadBody: () => RollupBody | undefined;
}

interface RollupTierInput extends RollupMeta {
  readonly hasSessions: readonly boolean[];
  readonly tally: Tally;
  readonly sidecar?: Tally;
  readonly titleOrders: readonly number[];
  readonly agentOrders: readonly number[];
  readonly openerOrders: readonly number[];
}

/** Encode a rebuilt tier once for both the sorted merge and the subsequent save. */
export const encodeTier = (input: RollupTierInput): RollupData => {
  const { hasSessions, tally, sidecar, titleOrders, agentOrders, openerOrders, ...meta } = input;
  const table = new StringTable();
  return {
    meta,
    body: {
      strings: table.strings,
      hasSessions: bitset(hasSessions),
      tally: openTally(encodeTally(tally, table)),
      sidecar: sidecar && openTally(encodeTally(sidecar, table)),
      titleOrders,
      agentOrders,
      openerOrders,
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

const checkMeta = (raw: unknown): RollupMeta => {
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
  return {
    queries,
    window,
    usageWindow,
    activityFloor,
    drivenByThreadHash,
    fileCount,
    manifestHash,
    skippedKeys,
    externalParentsHash,
    fallbackDeps: fallbackDeps as (readonly [string, boolean])[],
  };
};

const checkVouched = (raw: unknown): Vouched | undefined => {
  if (raw === undefined) return undefined;
  if (!isRecord(raw)) throw new Malformed();
  const out: Partial<Record<RollupTierNumber, string>> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (
      (key !== "1" && key !== "2" && key !== "3") ||
      typeof value !== "string" ||
      !HEX64.test(value)
    )
      throw new Malformed();
    out[Number(key) as RollupTierNumber] = value;
  }
  return out;
};

const checkBody = (raw: unknown, fileCount: number): RollupBody => {
  if (
    !isRecord(raw) ||
    !Array.isArray(raw.strings) ||
    !raw.strings.every((s): s is string => typeof s === "string")
  ) {
    throw new Malformed();
  }
  const {
    strings,
    hasSessions,
    tally: rawTally,
    sidecar: rawSidecar,
    titleOrders,
    agentOrders,
    openerOrders,
  } = raw;
  if (typeof hasSessions !== "string") throw new Malformed();
  const bits = Buffer.from(hasSessions, "base64");
  if (bits.length !== Math.ceil(fileCount / 8)) throw new Malformed();
  const decoder = new Decoder(strings);
  const tally = checkTally(rawTally, decoder);
  const sidecar =
    rawSidecar === undefined || rawSidecar === null ? undefined : checkTally(rawSidecar, decoder);
  return {
    strings,
    hasSessions: new Uint8Array(bits.buffer, bits.byteOffset, bits.byteLength),
    tally,
    sidecar,
    titleOrders: checkOrders(titleOrders, metadataCount(tally, "titles"), fileCount),
    agentOrders: checkOrders(agentOrders, metadataCount(tally, "agents"), fileCount),
    openerOrders: checkOrders(openerOrders, metadataCount(tally, "openers"), fileCount),
  };
};

const readTier = async (
  dir: string,
  harness: string,
  code: string,
  tierNumber: RollupTierNumber,
): Promise<RollupHeader | undefined> => {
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
    header.tier !== tierNumber
  ) {
    return undefined;
  }
  let meta: RollupMeta;
  let vouched: Vouched | undefined;
  try {
    meta = checkMeta(header.meta);
    vouched = checkVouched(header.vouched);
  } catch {
    return undefined;
  }
  const { bodyHash } = header;
  let rawBytes: Buffer | undefined = bytes;
  let loaded: RollupBody | null | undefined;
  const loadBody = (): RollupBody | undefined => {
    if (loaded !== undefined) return loaded ?? undefined;
    const buf = rawBytes!;
    rawBytes = undefined;
    const bodyBytes = buf.subarray(headerEnd + 1);
    if (sha256(bodyBytes) !== bodyHash) {
      loaded = null;
      return undefined;
    }
    try {
      loaded = checkBody(JSON.parse(bodyBytes.toString("utf8")), meta.fileCount);
      return loaded;
    } catch {
      loaded = null;
      return undefined;
    }
  };
  return {
    tier: tierNumber,
    salt: header.salt,
    checksum: headerSum,
    cacheStamp: header.cacheStamp,
    ...(vouched ? { vouched } : {}),
    meta,
    loadBody,
  };
};

/**
 * Reads rollup headers without hashing or parsing their bodies. Any tier written at the current
 * `.cache` stamp can vouch for unchanged hit tiers' checksums so those files stay untouched.
 */
export const readRollup = async (dir: string, harness: string, code: string, whole = true) => {
  const [stamp, t1, t2, t3] = await Promise.all([
    cacheFileStamp(dir, harness),
    whole ? readTier(dir, harness, code, 1) : undefined,
    readTier(dir, harness, code, 2),
    readTier(dir, harness, code, 3),
  ]);
  const loaded = [t1, t2, t3];
  const anchored = loaded.filter(
    (t): t is RollupHeader => t !== undefined && t.cacheStamp === stamp,
  );
  if (anchored.length === 0) return undefined;
  const salt = anchored[anchored.length - 1]!.salt;
  const validAnchored = anchored.filter((t) => t.salt === salt);
  const valid = (t: RollupHeader | undefined): RollupHeader | undefined => {
    if (!t || t.salt !== salt) return undefined;
    if (t.cacheStamp === stamp) return t;
    return validAnchored.some((a) => a.vouched?.[t.tier] === t.checksum) ? t : undefined;
  };
  return { salt, tier1: valid(t1), tier2: valid(t2), tier3: valid(t3), stamp };
};

const writeTier = async (
  dir: string,
  harness: string,
  code: string,
  salt: string,
  cacheStamp: string,
  tierNumber: RollupTierNumber,
  input: RollupData | undefined,
  vouched?: Vouched,
): Promise<void> => {
  const file = rollupPath(dir, harness, tierNumber);
  if (!input) {
    await rm(file, { force: true }).catch(() => undefined);
    return;
  }
  const { meta, body } = input;
  const bodyBytes = Buffer.from(
    JSON.stringify({
      strings: body.strings,
      hasSessions: Buffer.from(body.hasSessions).toString("base64"),
      tally: body.tally,
      ...(body.sidecar ? { sidecar: body.sidecar } : {}),
      titleOrders: body.titleOrders,
      agentOrders: body.agentOrders,
      openerOrders: body.openerOrders,
    }),
  );
  const bodyHash = sha256(bodyBytes);
  const hasVouched = vouched && Object.keys(vouched).length > 0;
  const prefix = `${MAGIC}\t${JSON.stringify({
    v: VERSION,
    code,
    salt,
    tier: tierNumber,
    bodyHash,
    cacheStamp,
    ...(hasVouched ? { vouched } : {}),
    meta,
  })}`;
  const headerBytes = Buffer.from(`${prefix}\t${sha256(prefix)}\n`);
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await ensureDir700(dir);
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(temporary, "w", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      forgetDir700(dir);
      await ensureDir700(dir);
      handle = await open(temporary, "w", 0o600);
    }
    try {
      const expected = headerBytes.length + bodyBytes.length;
      if ((await handle.writev([headerBytes, bodyBytes])).bytesWritten !== expected) {
        throw new Error("Incomplete rollup write");
      }
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } catch {
    await rm(temporary, { force: true }).catch(() => undefined);
  }
};

/** Publish tiers independently. Hit tiers need no encoding, hashing or disk write. */
export const writeRollup = async (
  dir: string,
  harness: string,
  code: string,
  salt: string,
  stamp: string,
  tier1: RollupData | RollupHeader | undefined,
  tier2: RollupData | RollupHeader | undefined,
  tier3: RollupData | RollupHeader | undefined,
  previousStamp?: string,
): Promise<void> => {
  const slots: [
    RollupData | RollupHeader | undefined,
    RollupData | RollupHeader | undefined,
    RollupData | RollupHeader | undefined,
  ] = [tier1, tier2, tier3];
  const isHit = (entry: RollupData | RollupHeader | undefined): entry is RollupHeader =>
    entry !== undefined && "checksum" in entry;
  const hasDirty = slots.some((entry) => entry !== undefined && !isHit(entry));
  // If every present tier hit (e.g. only a skipped tail changed .cache), re-anchor the hottest
  // present tier so its header vouches for the others against the new cache stamp.
  if (!hasDirty && stamp !== previousStamp) {
    for (let i = 2; i >= 0; i -= 1) {
      const entry = slots[i];
      if (isHit(entry)) {
        const body = entry.loadBody();
        if (body) slots[i] = { meta: entry.meta, body };
        break;
      }
    }
  }
  const vouched: Partial<Record<RollupTierNumber, string>> = {};
  for (let i = 0; i < 3; i += 1) {
    const entry = slots[i];
    if (isHit(entry)) vouched[(i + 1) as RollupTierNumber] = entry.checksum;
  }
  await Promise.all(
    slots.flatMap((entry, index) => {
      if (isHit(entry)) return [];
      return [
        writeTier(dir, harness, code, salt, stamp, (index + 1) as RollupTierNumber, entry, vouched),
      ];
    }),
  );
};
