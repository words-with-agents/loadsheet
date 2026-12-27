import type * as v from "valibot";
import { readReport } from "./direct.ts";
import { parser, SchemaError, type SchemaIssue } from "./parser.ts";
import { direct } from "./read.ts";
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

const newerVersionError = (input: unknown): SchemaError | undefined => {
  if (typeof input === "object" && input !== null && "schema" in input) {
    const version = input.schema;
    if (typeof version === "number" && version > 1) {
      return new SchemaError("Report", [
        {
          path: "$.schema",
          message: `was written by a newer loadsheet (schema ${version}); update loadsheet to read it`,
        },
      ]);
    }
  }
  return undefined;
};

const directReport = /* @__PURE__ */ direct(readReport, (bad): never => {
  throw (
    newerVersionError(bad) ?? new SchemaError("Report", [{ path: "$", message: "Invalid Report" }])
  );
});

/** Validates a Report using only the compiled direct reader, with no Valibot dependency. */
export const parseReportDirect = (input: unknown): Report => directReport(input);

let report: ((input: unknown) => Report) | undefined;

/** Validates a Report; keys it does not know are kept. */
export const parseReport = (input: unknown): Report =>
  (report ??= direct(readReport, parser(getReportSchema, "Report")))(input);
