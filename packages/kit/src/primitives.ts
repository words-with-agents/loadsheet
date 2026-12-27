// Browser-safe primitives shared by pack inventories without pulling in transcript or host code.
import type { Files } from "./index.ts";

export { sha256 } from "./sha256.ts";

/** A JSON value that is an object, not an array or null. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `work(text)`, shared with the scan's other harnesses when `files` are a scan's. */
export const once = <T>(files: Files, work: (text: string) => T, text: string): T =>
  files.once ? files.once(work, text) : work(text);
