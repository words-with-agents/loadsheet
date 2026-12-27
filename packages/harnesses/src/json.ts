// Reading the JSON harnesses write, where a line or file that is not JSON counts as absent.
import { isRecord } from "@loadsheet/kit/primitives";

/** A JSON value when it is an object. */
export const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  isRecord(value) ? value : undefined;

/** JSON text as a value; undefined when it is not JSON. */
export const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    // A line a harness was still writing, or a file it never finished: there is nothing in it to read.
    return undefined;
  }
};

const isJsonWhitespace = (code: number): boolean =>
  code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;

/** Whether the text could hold a JSON object: starts with `{` and ends with `}` around whitespace. */
export const looksLikeJsonObject = (text: string): boolean => {
  let start = 0;
  let end = text.length;
  while (start < end && isJsonWhitespace(text.charCodeAt(start))) start += 1;
  if (start === end || text.charCodeAt(start) !== 0x7b) return false;
  while (end > start && isJsonWhitespace(text.charCodeAt(end - 1))) end -= 1;
  return text.charCodeAt(end - 1) === 0x7d;
};

/** JSON text's object; undefined when the text is not JSON or holds no object. */
export const jsonRecord = (text: string): Record<string, unknown> | undefined => {
  if (!looksLikeJsonObject(text)) return undefined;
  const value = parseJson(text);
  return isRecord(value) ? value : undefined;
};

/** JSON text's object; empty when there is no text, or it is not JSON or holds no object. */
export const jsonObject = (text: string | undefined): Record<string, unknown> =>
  (text === undefined ? undefined : jsonRecord(text)) ?? {};

/** A JSON value when it is a string. */
export const stringOf = (value: unknown): string | undefined =>
  typeof value === "string" ? value : undefined;

/** A JSON value's strings, when it is an array; empty when it is not. */
export const stringList = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [];
