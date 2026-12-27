// The scan cache's string table and the checks that read an entry back from it. On disk every
// string is an index into one table per cache file.
import type { Day, Thread } from "@loadsheet/schema";

/** Thrown while decoding a malformed entry, which then opens as a miss. */
export class Malformed extends Error {}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const DAY = /^\d{4}-\d{2}-\d{2}$/u;

/** A `YYYY-MM-DD` calendar day, which the window filter compares as a string. */
const isDay = (text: string) => {
  if (!DAY.test(text)) return false;
  const time = Date.parse(`${text}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === text;
};

/** A cache file's strings, each stored once and referred to by index. */
export class StringTable {
  readonly strings: string[];
  #index: Map<string, number> | undefined;

  constructor(strings: readonly string[] = []) {
    if (strings.length > 0) {
      this.strings = strings.slice();
    } else {
      this.strings = [];
      this.#index = new Map();
    }
  }

  static from(strings: readonly string[]): StringTable {
    return new StringTable(strings);
  }

  #buildIndex(): Map<string, number> {
    const index = new Map<string, number>();
    // Append-only tables can contain duplicates. The first occurrence wins.
    for (let i = this.strings.length - 1; i >= 0; i--) index.set(this.strings[i]!, i);
    this.#index = index;
    return index;
  }

  ref(text: string): number {
    const map = this.#index ?? this.#buildIndex();
    let index = map.get(text);
    if (index === undefined) {
      index = this.strings.push(text) - 1;
      map.set(text, index);
    }
    return index;
  }
}

/** Reads encoded counters and string references, throwing Malformed on anything else. */
export class Decoder {
  readonly strings: readonly string[];
  /** Per string: 0 not checked yet, 1 a day, -1 not one. */
  readonly #days: Int8Array;

  constructor(strings: readonly string[]) {
    this.strings = strings;
    this.#days = new Int8Array(strings.length);
  }

  /** `value` as an index into the table. */
  ref(value: unknown): number {
    if (typeof value !== "number" || !Number.isInteger(value)) throw new Malformed();
    if (value < 0 || value >= this.strings.length) throw new Malformed();
    return value;
  }

  text(value: unknown): string {
    const text = this.strings[this.ref(value)];
    if (text === undefined) throw new Malformed();
    return text;
  }

  /** A `YYYY-MM-DD` calendar day, which the window filter compares as a string. */
  day(value: unknown): Day {
    const index = this.ref(value);
    const text = this.strings[index];
    if (text === undefined) throw new Malformed();
    if (this.#days[index] === 0) this.#days[index] = isDay(text) ? 1 : -1;
    if (this.#days[index] === -1) throw new Malformed();
    return text;
  }

  /** A usage cell's thread, `main` or `subagent`. */
  thread(value: unknown): Thread {
    const text = this.text(value);
    if (text !== "main" && text !== "subagent") throw new Malformed();
    return text;
  }

  count(value: unknown): number {
    if (!isCount(value)) throw new Malformed();
    return value;
  }

  /** A limit reading's value: a finite number of at least 0, or -1 for none. */
  gauge(value: unknown): number {
    if (value !== -1 && !(typeof value === "number" && Number.isFinite(value) && value >= 0)) {
      throw new Malformed();
    }
    return value;
  }

  /** `value` as an array whose length is a multiple of `stride`. */
  tuples(value: unknown, stride: number): unknown[] {
    if (!Array.isArray(value) || value.length % stride !== 0) throw new Malformed();
    return value;
  }
}
