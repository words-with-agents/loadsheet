// Reads T3 Code's usage cache from its bytes, so that a scan parses only the records it counts. The
// cache is about 100 MB, and `JSON.parse` of it whole holds several times that as objects. One pass
// over the bytes finds where each `files` entry's provider and record arrays sit, and where each
// record's dedupe key does, and parses the root's small members; a reader then parses only the
// arrays it needs, one file at a time, and reads the other files' keys from the index.
// The pass also validates the JSON grammar of values it skips, without allocating their contents.

/** An array of records: where it sits in the bytes, and its records' keys in `CacheIndex.keys`. */
export interface Records {
  /** From the `[` to past the `]`. */
  readonly start: number;
  readonly end: number;
  /** Its keys are `keys` slots `from` to before `to`. */
  readonly from: number;
  readonly to: number;
}

/** A `files` entry that is an object: its path, its provider when a string, and its record arrays. */
interface CacheEntry {
  readonly path: string;
  readonly provider: string | undefined;
  /** `r`, when an array. */
  readonly r: Records | undefined;
  /** `t`, when an array. */
  readonly t: Records | undefined;
}

/**
 * Each record's dedupe key, the string at its index 8, as three numbers per slot: its `keyHash`,
 * or -1 for one written with a `\u` escape, then where its quotes sit.
 */
interface Keys {
  readonly slots: Int32Array;
}

/** The cache as far as the reducer reads it. */
export interface CacheIndex {
  readonly version: unknown;
  readonly models: unknown;
  /** In the order `JSON.parse` gives them; undefined when `files` is not an object. */
  readonly entries: readonly CacheEntry[] | undefined;
  readonly keys: Keys;
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COMMA = 0x2c;
const COLON = 0x3a;
const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;

const SPACE = new Uint8Array(256);
for (const char of " \t\n\r") SPACE[char.charCodeAt(0)] = 1;

const fail = (): never => {
  throw new Error("not JSON");
};

const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

export const skipSpace = (bytes: Uint8Array, at: number) => {
  while (SPACE[bytes[at]!]) at += 1;
  return at;
};

const digit = (byte: number) => byte >= 0x30 && byte <= 0x39;
const hex = (byte: number) => digit(byte) || ((byte | 0x20) >= 0x61 && (byte | 0x20) <= 0x66);

/**
 * Where the string that opens at `at` closes; throws on invalid escapes or raw control bytes.
 */
const stringEnd = (bytes: Uint8Array, at: number) => {
  for (let index = at + 1; index < bytes.length; index += 1) {
    const code = bytes[index]!;
    if (code === QUOTE) return index;
    if (code === BACKSLASH) {
      const escape = bytes[++index] ?? 0;
      if (escape === 0x75) {
        for (let offset = 0; offset < 4; offset += 1) {
          if (!hex(bytes[++index]!)) fail();
        }
      } else if (ESCAPES[escape] === -1) fail();
    } else if (code < 0x20) fail();
  }
  return fail();
};

/** The string from the quote at `at` to the one at `close`, decoded. */
const stringAt = (bytes: Uint8Array, at: number, close: number): string => {
  for (let index = at + 1; index < close; index += 1) {
    if (bytes[index] === BACKSLASH) {
      return JSON.parse(decoder.decode(bytes.subarray(at, close + 1))) as string; // A quoted string.
    }
  }
  return decoder.decode(bytes.subarray(at + 1, close));
};

// FNV-1a over a key's UTF-8 bytes, kept to 30 bits: a small integer a Set holds without boxing.
const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const HASH_MASK = 0x3fffffff;
const ESCAPED = -1;

/** The hash the index holds of a key: FNV-1a over its UTF-8 bytes. */
export const keyHash = (key: string) => {
  let hash = FNV_OFFSET;
  const byte = (value: number) => {
    hash = Math.imul(hash ^ value, FNV_PRIME);
  };
  for (let index = 0; index < key.length; index += 1) {
    let code = key.charCodeAt(index);
    if (code < 0x80) {
      byte(code);
      continue;
    }
    const next = key.charCodeAt(index + 1);
    if (code >= 0xd800 && code < 0xdc00 && next >= 0xdc00 && next < 0xe000) {
      code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
      index += 1;
    } else if (code >= 0xd800 && code < 0xe000) code = 0xfffd;
    if (code < 0x800) {
      byte(0xc0 | (code >> 6));
    } else if (code < 0x10000) {
      byte(0xe0 | (code >> 12));
      byte(0x80 | ((code >> 6) & 0x3f));
    } else {
      byte(0xf0 | (code >> 18));
      byte(0x80 | ((code >> 12) & 0x3f));
      byte(0x80 | ((code >> 6) & 0x3f));
    }
    byte(0x80 | (code & 0x3f));
  }
  return hash & HASH_MASK;
};

/** The byte each one-letter escape stands for, by its letter; -1 for `\u` and the rest. */
const ESCAPES = new Int16Array(256).fill(-1);
for (const [letter, byte] of [
  ['"', QUOTE],
  ["\\", BACKSLASH],
  ["/", 0x2f],
  ["b", 0x08],
  ["f", 0x0c],
  ["n", 0x0a],
  ["r", 0x0d],
  ["t", 0x09],
] as const) {
  ESCAPES[letter.charCodeAt(0)] = byte;
}

/** The keys an index pass found so far. */
class KeyList implements Keys {
  slots = new Int32Array(3 * 4096);
  count = 0;

  /**
   * Records the key string that opens at `at`, and returns where it closes. The hash is of the
   * string's UTF-8 bytes, so a short escape such as `\"` is hashed as the byte it stands for; a key
   * with a `\u` escape is left unhashed.
   */
  add(bytes: Uint8Array, at: number): number {
    let hash = FNV_OFFSET;
    let unhashed = false;
    let close = at + 1;
    for (; ; close += 1) {
      let code = bytes[close];
      if (code === QUOTE) break;
      if (code === undefined || code < 0x20) return fail();
      if (code === BACKSLASH) {
        close += 1;
        code = ESCAPES[bytes[close] ?? 0]!;
        if (code === -1) {
          unhashed = true;
          close = stringEnd(bytes, at);
          break;
        }
      }
      hash = Math.imul(hash ^ code, FNV_PRIME);
    }
    hash = unhashed ? ESCAPED : hash & HASH_MASK;
    if (3 * this.count + 3 > this.slots.length) {
      const grown = new Int32Array(this.slots.length * 2);
      grown.set(this.slots);
      this.slots = grown;
    }
    const slot = 3 * this.count;
    this.slots[slot] = hash;
    this.slots[slot + 1] = at;
    this.slots[slot + 2] = close;
    this.count += 1;
    return close;
  }
}

/** The deepest nesting the pass follows; past it, a document is not one T3 writes. */
const MAX_DEPTH = 256;

/** The record index that holds its dedupe key. */
const KEY_INDEX = 8;

/**
 * Where the array or object that opens at `at` ends. With `keys`, the value is an array of
 * records and the string at each record's index 8 goes to `keys`.
 */
const nestedEnd = (bytes: Uint8Array, at: number, depth: number, keys?: KeyList): number => {
  if (depth === MAX_DEPTH) fail();
  const object = bytes[at] === OPEN_OBJECT;
  const close = object ? CLOSE_OBJECT : CLOSE_ARRAY;
  at = skipSpace(bytes, at + 1);
  if (bytes[at] === close) return at + 1;
  for (let field = 0; ; field += 1) {
    if (object) {
      if (bytes[at] !== QUOTE) fail();
      at = skipSpace(bytes, stringEnd(bytes, at) + 1);
      if (bytes[at] !== COLON) fail();
      at = skipSpace(bytes, at + 1);
    }
    const code = bytes[at];
    const end =
      keys && depth === 0 && code === OPEN_ARRAY
        ? nestedEnd(bytes, at, 1, keys)
        : keys && depth === 1 && field === KEY_INDEX && code === QUOTE
          ? keys.add(bytes, at) + 1
          : valueEnd(bytes, at, depth + 1);
    at = skipSpace(bytes, end);
    if (bytes[at] === close) return at + 1;
    if (bytes[at] !== COMMA) fail();
    at = skipSpace(bytes, at + 1);
  }
};

const numberEnd = (bytes: Uint8Array, at: number): number => {
  if (bytes[at] === 0x2d) at += 1;
  if (!digit(bytes[at]!)) fail();
  if (bytes[at++] !== 0x30) while (digit(bytes[at]!)) at += 1;
  if (bytes[at] === 0x2e) {
    if (!digit(bytes[++at]!)) fail();
    do at += 1;
    while (digit(bytes[at]!));
  }
  if (bytes[at] === 0x65 || bytes[at] === 0x45) {
    at += 1;
    if (bytes[at] === 0x2b || bytes[at] === 0x2d) at += 1;
    if (!digit(bytes[at]!)) fail();
    do at += 1;
    while (digit(bytes[at]!));
  }
  return at;
};

/** Where the value that starts at `at` ends. */
export const valueEnd = (bytes: Uint8Array, at: number, depth = 0): number => {
  const code = bytes[at]!;
  if (code === QUOTE) return stringEnd(bytes, at) + 1;
  if (code === OPEN_ARRAY || code === OPEN_OBJECT) return nestedEnd(bytes, at, depth);
  if (digit(code) || code === 0x2d) return numberEnd(bytes, at);
  const literal =
    code === 0x6e ? "null" : code === 0x74 ? "true" : code === 0x66 ? "false" : undefined;
  if (!literal) return fail();
  for (let offset = 1; offset < literal.length; offset += 1) {
    if (bytes[at + offset] !== literal.charCodeAt(offset)) fail();
  }
  return at + literal.length;
};

/**
 * Walks the object that opens at `at`, calling `member` with each key and where its value starts;
 * `member` returns where the value ends. Returns where the object ends.
 */
const members = (
  bytes: Uint8Array,
  at: number,
  member: (key: string, value: number) => number,
): number => {
  at = skipSpace(bytes, at + 1);
  if (bytes[at] === CLOSE_OBJECT) return at + 1;
  for (;;) {
    if (bytes[at] !== QUOTE) fail();
    const close = stringEnd(bytes, at);
    const key = stringAt(bytes, at, close);
    at = skipSpace(bytes, close + 1);
    if (bytes[at] !== COLON) fail();
    at = skipSpace(bytes, member(key, skipSpace(bytes, at + 1)));
    if (bytes[at] === CLOSE_OBJECT) return at + 1;
    if (bytes[at] !== COMMA) fail();
    at = skipSpace(bytes, at + 1);
  }
};

const parseAt = (bytes: Uint8Array, start: number, end: number): unknown =>
  JSON.parse(decoder.decode(bytes.subarray(start, end)));

const readRecords = (bytes: Uint8Array, at: number, keys: KeyList): Records => {
  const from = keys.count;
  const end = nestedEnd(bytes, at, 0, keys);
  return { start: at, end, from, to: keys.count };
};

const readEntry = (bytes: Uint8Array, at: number, path: string, keys: KeyList) => {
  let provider: string | undefined;
  let r: Records | undefined;
  let t: Records | undefined;
  const end = members(bytes, at, (key, value) => {
    const array = bytes[value] === OPEN_ARRAY;
    if (array && (key === "r" || key === "t")) {
      const records = readRecords(bytes, value, keys);
      if (key === "r") r = records;
      else t = records;
      return records.end;
    }
    const close = valueEnd(bytes, value);
    if (key === "p") {
      provider = bytes[value] === QUOTE ? stringAt(bytes, value, close - 1) : undefined;
    } else if (key === "r") r = undefined;
    else if (key === "t") t = undefined;
    return close;
  });
  return { entry: { path, provider, r, t }, end };
};

/** The `files` object at `at`: its entries, a key given twice holding its first place and last value. */
const readFiles = (bytes: Uint8Array, at: number, keys: KeyList) => {
  const list: (CacheEntry | undefined)[] = [];
  const places = new Map<string, number>();
  const end = members(bytes, at, (path, value) => {
    let place = places.get(path);
    if (place === undefined) {
      place = list.length;
      places.set(path, place);
      list.push(undefined);
    }
    if (bytes[value] !== OPEN_OBJECT) {
      list[place] = undefined;
      return valueEnd(bytes, value);
    }
    const read = readEntry(bytes, value, path, keys);
    list[place] = read.entry;
    return read.end;
  });
  return { entries: list.filter((entry) => entry !== undefined), end };
};

/**
 * Where a T3 Code usage cache's entries and their records' keys sit, read without parsing the
 * records; throws where the bytes are not one JSON object.
 */
export const indexScanCache = (bytes: Uint8Array): CacheIndex => {
  let version: unknown;
  let models: unknown;
  let entries: CacheEntry[] | undefined;
  const keys = new KeyList();
  let at = skipSpace(bytes, 0);
  if (bytes[at] !== OPEN_OBJECT) fail();
  at = members(bytes, at, (key, value) => {
    if (key === "files") {
      if (bytes[value] === OPEN_OBJECT) {
        const files = readFiles(bytes, value, keys);
        entries = files.entries;
        return files.end;
      }
      entries = undefined;
      return valueEnd(bytes, value);
    }
    const end = valueEnd(bytes, value);
    if (key === "version") version = parseAt(bytes, value, end);
    else if (key === "models") models = parseAt(bytes, value, end);
    return end;
  });
  if (skipSpace(bytes, at) !== bytes.length) fail();
  return { version, models, entries, keys: { slots: keys.slots.subarray(0, 3 * keys.count) } };
};

/** The records, parsed. */
export const parseRecords = (bytes: Uint8Array, { start, end }: Records): unknown[] =>
  parseAt(bytes, start, end) as unknown[]; // The index found an array there.

/**
 * Calls `found` with each of the records' keys whose hash `wanted` holds, so that the others are
 * never decoded. A key written with a `\u` escape is always passed, since it has no hash.
 */
export const eachKey = (
  bytes: Uint8Array,
  index: CacheIndex,
  { from, to }: Records,
  wanted: ReadonlySet<number>,
  found: (key: string) => void,
) => {
  const { slots } = index.keys;
  for (let slot = 3 * from; slot < 3 * to; slot += 3) {
    const hash = slots[slot]!;
    if (hash === ESCAPED || wanted.has(hash))
      found(stringAt(bytes, slots[slot + 1]!, slots[slot + 2]!));
  }
};
