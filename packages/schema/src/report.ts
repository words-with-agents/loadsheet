import type * as v from "valibot";
import { compiledReportParser, SchemaError, type SchemaIssue } from "./compile.ts";
import { getReportSchema, lazySchema } from "./report-schema.ts";
import type { Report } from "./types.ts";

export type * from "./types.ts";
export {
  ACTIVITY_SECONDS,
  DATED_STATE,
  isProjectKey,
  isRepositoryKey,
  joinRuns,
  MAX_FILE_BYTES,
  MEMORY_ARCHIVABLE_FRONTMATTER,
  MEMORY_FRONTMATTER,
  MEMORY_FRONTMATTER_START,
  orgOf,
  parseId,
  refId,
  RULES,
  RUN_GAP_SECONDS,
  shareableReport,
  SIGNALS,
  STALE_MEMORY_DAYS,
  titleKey,
  TURN_LENGTH_SECONDS,
} from "./helpers.ts";
export { SchemaError, type SchemaIssue };

/** Validates a Report with valibot (without JSON Schema descriptions); see parseReport. */
export const ReportSchema: v.GenericSchema<unknown, Report> =
  /* @__PURE__ */ lazySchema(getReportSchema);

/** Validates a Report; keys it does not know are kept. */
export const parseReport: (input: unknown) => Report = /* @__PURE__ */ compiledReportParser(
  getReportSchema,
  "Report",
);
