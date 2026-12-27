import { isCalendarDay } from "./helpers.ts";

export type Row = Record<string, unknown>;
type FieldReader = (value: unknown, strip: boolean) => unknown;
type FieldSpec = FieldReader | readonly [FieldReader];
type Check = (value: never) => boolean;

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

export const copyExtra = (input: Row, out: Row): Row => {
  for (const key in input) {
    if (!Object.hasOwn(out, key) && safe(input, key)) out[key] = input[key];
  }
  return out;
};

const applyField = (spec: FieldSpec, value: unknown, strip: boolean) =>
  typeof spec === "function" ? spec(value, strip) : array(value, spec[0], strip);

export const looseObj = (
  req: Record<string, FieldSpec>,
  opt?: Record<string, FieldSpec>,
  predicates?: readonly Check[],
) => {
  const reqEntries = Object.entries(req);
  const optEntries = opt ? Object.entries(opt) : undefined;
  return (value: unknown, strip: boolean): Row => {
    const row = object(value);
    const out: Row = {};
    for (let i = 0; i < reqEntries.length; i++) {
      const [key, spec] = reqEntries[i]!;
      out[key] = applyField(spec, row[key], strip);
    }
    let size = reqEntries.length;
    if (optEntries) {
      for (let i = 0; i < optEntries.length; i++) {
        const [key, spec] = optEntries[i]!;
        const field = row[key];
        if (field !== undefined) {
          out[key] = applyField(spec, field, strip);
          size++;
        }
      }
    }
    if (predicates) {
      for (let i = 0; i < predicates.length; i++) {
        if (!predicates[i]!(out as never)) fail();
      }
    }
    if (!strip) {
      let keys = 0;
      for (const _ in row) keys++;
      if (keys !== size) copyExtra(row, out);
    }
    return out;
  };
};

export const record = (input: unknown, parse: (value: unknown) => unknown) => {
  const values = object(input);
  const out: Row = {};
  for (const key in values) if (safe(values, key)) out[key] = parse(values[key]);
  return out;
};

export const array = (input: unknown, parse: FieldReader, strip: boolean) => {
  if (!Array.isArray(input)) return fail();
  const len = input.length;
  const out: unknown[] = Array<unknown>(len);
  for (let i = 0; i < len; i++) out[i] = parse(input[i], strip);
  return out;
};

export const string = (x: unknown) => (typeof x === "string" ? x : fail());
export const nonEmpty = (x: unknown) => (typeof x === "string" && x.length ? x : fail());
let lastDay: string | undefined;
export const day = (x: unknown) => {
  if (typeof x === "string") {
    if (x === lastDay) return x;
    if (isCalendarDay(x)) return (lastDay = x);
  }
  return fail();
};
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
