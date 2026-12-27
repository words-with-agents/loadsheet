import { isCalendarDay } from "./helpers.ts";

export type Row = Record<string, unknown>;

// Stop at the first mismatch. Only this sentinel asks Valibot to collect the full diagnostics.
const invalid = Symbol("invalid");
export const fail = (): never => {
  throw invalid;
};

export const direct =
  <T>(read: (input: unknown, strip: boolean) => Row, diagnose: (input: unknown) => T) =>
  (input: unknown, strip = false): T => {
    try {
      // The schema test regenerates each reader from the same schema that infers T.
      return read(input, strip) as T;
    } catch (error) {
      if (error !== invalid) throw error;
      return diagnose(input);
    }
  };

export const object = (input: unknown): Row => {
  if (!input || typeof input !== "object") fail();
  return input as Row;
};

const safe = (input: Row, key: string) =>
  key !== "__proto__" && key !== "constructor" && key !== "prototype" && Object.hasOwn(input, key);

export const loose = (input: Row, out: Row, strip: boolean, fields: number): Row => {
  if (!strip) {
    // Most rows have no extra fields. Avoid a hash lookup for every known field.
    let keys = 0;
    for (const _ in input) keys++;
    if (keys === fields) return out;
    for (const key in input) {
      if (!Object.hasOwn(out, key) && safe(input, key)) out[key] = input[key];
    }
  }
  return out;
};

export const record = (input: unknown, parse: (value: unknown) => unknown) => {
  const values = object(input);
  const out: Row = {};
  for (const key in values) if (safe(values, key)) out[key] = parse(values[key]);
  return out;
};

export const array = (
  input: unknown,
  parse: (value: unknown, strip: boolean) => unknown,
  strip: boolean,
) => {
  if (!Array.isArray(input)) return fail();
  const out: unknown[] = [];
  out.length = input.length;
  for (let i = 0; i < input.length; i++) out[i] = parse(input[i], strip);
  return out;
};

export const string = (x: unknown) => (typeof x === "string" ? x : fail());
export const nonEmpty = (x: unknown) => (typeof x === "string" && x.length ? x : fail());
export const day = (x: unknown) => (typeof x === "string" && isCalendarDay(x) ? x : fail());
export const number = (x: unknown) => (typeof x === "number" && !Number.isNaN(x) ? x : fail());
export const count = (x: unknown) =>
  typeof x === "number" && Number.isInteger(x) && x >= 0 ? x : fail();
export const boolean = (x: unknown) => (typeof x === "boolean" ? x : fail());

// Repeated projects, models and tools account for most matches in a large usage table.
export const pattern = (regex: RegExp, min: number) => {
  const seen = new Set<string>();
  return (input: unknown) => {
    const value = string(input);
    if (!seen.has(value)) {
      if (value.length < min || !regex.test(value)) fail();
      if (seen.size < 2048 && value.length <= 256) seen.add(value);
    }
    return value;
  };
};
export const check = <T>(value: unknown, predicate: (value: T) => boolean) => {
  if (!predicate(value as T)) fail();
};
