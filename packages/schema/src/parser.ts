import * as v from "valibot";

/** One reason a document did not validate, at a JSON path such as `$.sheet[0].lines[3].path`. */
export interface SchemaIssue {
  path: string;
  message: string;
}

/** Thrown by parseScan, parseReport and parseConfig; its message lists every issue with its path. */
export class SchemaError extends Error {
  readonly issues: SchemaIssue[];

  constructor(what: string, issues: SchemaIssue[]) {
    super(
      `Invalid ${what}:\n${issues.map((issue) => `  ${issue.path}: ${issue.message}`).join("\n")}`,
    );
    this.name = "SchemaError";
    this.issues = issues;
  }
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/u;

type PathItem = NonNullable<v.BaseIssue<unknown>["path"]>[number];

const pathOf = (items: readonly PathItem[]) =>
  items.reduce((path, { key }) => {
    if (typeof key === "number") return `${path}[${key}]`;
    if (typeof key === "string" && IDENTIFIER.test(key)) return `${path}.${key}`;
    return `${path}[${JSON.stringify(key)}]`;
  }, "$");

// A union reports one generic issue. When an option got past its type check (its issues sit
// deeper than the union), those issues say what is wrong; their paths start at the union.
const leaves = (issue: v.BaseIssue<unknown>, prefix: readonly PathItem[] = []): SchemaIssue[] => {
  const path = [...prefix, ...(issue.path ?? [])];
  const deeper =
    issue.type === "union" ? (issue.issues ?? []).filter((sub) => sub.path?.length) : [];
  if (deeper.length) return deeper.flatMap((sub) => leaves(sub, path));
  return [{ path: pathOf(path), message: issue.message }];
};

export const parser =
  <T>(getSchema: () => v.GenericSchema<unknown, T>, what: string) =>
  (input: unknown): T => {
    // A newer writer may have changed anything, so its version is the only issue worth reporting.
    if (typeof input === "object" && input !== null && "schema" in input) {
      const version = input.schema;
      if (typeof version === "number" && version > 1) {
        throw new SchemaError(what, [
          {
            path: "$.schema",
            message: `was written by a newer loadsheet (schema ${version}); update loadsheet to read it`,
          },
        ]);
      }
    }
    const result = v.safeParse(getSchema(), input);
    if (result.success) return result.output;
    throw new SchemaError(
      what,
      result.issues.flatMap((issue) => leaves(issue)),
    );
  };
