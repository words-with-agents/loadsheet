// Compile the public contract ahead of time. The schema snapshot test updates the readers
// together with the JSON Schemas. Reject unfamiliar nodes instead of dropping a constraint.
import * as checks from "../src/checks.ts";
import * as helpers from "../src/helpers.ts";
import { getReportParts } from "../src/report-schema.ts";
import { getScanSchema } from "../src/schemas.ts";

interface Node {
  type: string;
  entries?: Record<string, Node>;
  pipe?: [Node, ...Node[]];
  item?: Node;
  items?: Node[];
  key?: Node;
  value?: Node;
  wrapped?: Node;
  options?: unknown[];
  literal?: unknown;
  requirement?: unknown;
  default?: unknown;
}

const quote = (text: unknown) => JSON.stringify(text);
const access = (key: string) => (/^\w+$/.test(key) ? "." + key : "[" + quote(key) + "]");
const title = (key: string) => key.replace(/(?:^|-)(\w)/g, (_, c: string) => c.toUpperCase());
const unsupported = (node: Node): never => {
  throw new Error("Unsupported schema action or node: " + node.type);
};

export const generate = () => {
  const parts = getReportParts();
  const names = new Map<unknown, string>(
    Object.entries(parts).map(([name, node]) => [node, title(name.replace(/Schema$/, ""))]),
  );
  const readers = new Map<string, string>();
  const withStrip = new Set<string>();
  const declare = (name: string, body: string, strip = false) => {
    const known = readers.get(body);
    if (known) return known;
    if ([...readers.values()].includes(name)) throw new Error("Conflicting reader " + name);
    readers.set(body, name);
    if (strip) withStrip.add(name);
    return name;
  };

  function reader(schema: Node, path: string): string {
    path = names.get(schema) ?? path;
    const name = "read" + path;
    const node = schema.pipe?.[0] ?? schema;
    const actions = schema.pipe?.slice(1) ?? [];
    let strip = node.type === "array" || node.type === "loose_object";
    function invoke(schema: Node, path: string, field: string): string {
      if (schema.type === "array" && !schema.pipe) {
        strip = true;
        const item = reader(schema.item!, (names.get(schema) ?? path) + "Item");
        return `read.array(${field},${item},strip)`;
      }
      const fn = reader(schema, path);
      if (withStrip.has(fn)) strip = true;
      return `${fn}(${field}${withStrip.has(fn) ? ",strip" : ""})`;
    }

    if (node.pipe) return unsupported(node);
    const expression = (body: string) => declare(name, "(x:unknown) => " + body);
    const validate = (action: Node) => {
      if (action.type === "length")
        return "if(out.length!==" + quote(action.requirement) + ") read.fail();";
      const predicate = Object.entries(checks).find(([, fn]) => fn === action.requirement);
      if (action.type !== "check" || !predicate) return unsupported(action);
      return "read.check(out,checks." + predicate[0] + ");";
    };
    const finish = (body: string, result = "out") => {
      const args = strip ? "value:unknown, strip:boolean" : "value:unknown";
      return declare(
        name,
        `(${args}) => {
        ${body}
        ${actions.map(validate).join("\n")}
        return ${result};
      }`,
        strip,
      );
    };

    if (node.type === "loose_object" || node.type === "object") {
      const loose = node.type === "loose_object";
      const required: string[] = [];
      const optional: string[] = [];
      for (const [key, entry] of Object.entries(node.entries!)) {
        const field = "row" + access(key);
        const child = path + title(key);
        if (entry.type !== "optional") {
          required.push(`${quote(key)}: ${invoke(entry, child, field)}`);
          continue;
        }
        if (entry.default !== undefined || entry.pipe) return unsupported(entry);
        const target = "out" + access(key);
        const parse = invoke(entry.wrapped!, child, field);
        // Loose readers copy explicit undefined with the extra fields in keep mode.
        optional.push(
          loose
            ? `if(${field}!==undefined) { ${target}=${parse}; size++; }`
            : `if(${quote(key)} in row) ${target}=${field}===undefined?undefined:${parse};`,
        );
      }
      const count = loose && optional.length > 0;
      const body = `const row=read.object(value);
        const out:read.Row={${required.join(",")}};
        ${count ? `let size=${required.length};` : ""}
        ${optional.join("\n")}`;
      return finish(
        body,
        loose ? `read.loose(row,out,strip,${count ? "size" : required.length})` : "out",
      );
    }
    if (node.type === "array") {
      const item = reader(node.item!, path + "Item");
      return finish(`const out=read.array(value,${item},strip);`);
    }
    if (node.type === "strict_tuple") {
      const items = node.items!.map((n, i) => invoke(n, path + i, `value[${i}]`));
      return finish(`if(!Array.isArray(value)||value.length!==${items.length}) return read.fail();
        const out=[${items.join(",")}];`);
    }
    if (
      node.type === "record" &&
      !actions.length &&
      reader(node.key!, path + "Key") === "read.string"
    )
      return expression("read.record(x," + reader(node.value!, path + "Value") + ")");
    if (node.type === "nullable" && !actions.length && node.default === undefined)
      return expression("x===null?null:" + reader(node.wrapped!, path + "Value") + "(x)");
    if (node.type === "union" && !actions.length && node.options?.every((x) => !(x as Node).pipe)) {
      const types = (node.options as Node[]).map((x) => x.type);
      if (types.join(",") === "string,number,boolean")
        return expression('typeof x==="string" || typeof x==="boolean" ? x : read.number(x)');
    }
    if (node.type === "picklist" && !actions.length)
      return expression(node.options!.map((x) => "x===" + quote(x)).join("||") + "?x:read.fail()");
    if (node.type === "literal" && !actions.length)
      return expression("x===" + quote(node.literal) + "?x:read.fail()");
    if (!actions.length && ["string", "number", "boolean"].includes(node.type))
      return "read." + node.type;
    if (node.type === "number") {
      const tests = actions.map((action) => {
        if (action.type === "integer") return "Number.isInteger(x)";
        if (action.type === "min_value") return "x>=" + quote(action.requirement);
        if (action.type === "max_value") return "x<=" + quote(action.requirement);
        return unsupported(action);
      });
      if (tests.join("&&") === "Number.isInteger(x)&&x>=0") return "read.count";
      return expression('typeof x==="number"&&' + tests.join("&&") + "?x:read.fail()");
    }
    if (node.type === "string") {
      const [first, second] = actions;
      if (
        actions.length === 2 &&
        first?.type === "iso_date" &&
        second?.type === "check" &&
        second.requirement === helpers.isCalendarDay
      )
        return "read.day";
      if (
        actions.length === 2 &&
        first?.type === "iso_timestamp" &&
        second?.type === "check" &&
        second.requirement === checks.timestampDay
      )
        return expression(
          "typeof x==='string' && ISO_TIMESTAMP_REGEX.test(x) && checks.timestampDay(x)?x:read.fail()",
        );
      const min = first?.type === "min_length" ? actions.shift()!.requirement : 0;
      if (!actions.length && min === 1) return "read.nonEmpty";
      const regex = actions[0]?.requirement;
      if (
        actions.length === 1 &&
        actions[0]?.type === "regex" &&
        regex instanceof RegExp &&
        !regex.sticky &&
        !regex.global
      ) {
        const shared = Object.entries(helpers).find(([, value]) => value === regex);
        const pattern = shared ? "helpers." + shared[0] : regex.toString();
        return declare(name, "/* @__PURE__ */ read.pattern(" + pattern + "," + quote(min) + ")");
      }
    }
    return unsupported(node);
  }
  // Keep the Scan-only readers out of the report subpath, even without tree shaking.
  reader(parts.reportSchema as unknown as Node, "Report");
  const reportSize = readers.size;
  reader(getScanSchema() as unknown as Node, "Scan");

  const scanBodies = [...readers.keys()].slice(reportSize).join("\n");
  const references = new Set(scanBodies.match(/\bread[A-Z]\w*/g));
  const shared = new Set(
    [...readers.values()].slice(0, reportSize).filter((name) => references.has(name)),
  );
  const header = `// Generated from the Valibot schemas by test/generate.ts. Update with vp test packages/schema -u.`;
  const imports = `import * as checks from "./checks.ts";
import * as read from "./read.ts";`;
  const declarations = [...readers].map(([body, name]) => {
    const exported = shared.has(name) || name === "readReport" || name === "readScan";
    return `${exported ? "export " : ""}const ${name} = ${body};`;
  });
  return {
    "direct.ts": `${header}
import { ISO_TIMESTAMP_REGEX } from "valibot";
import * as helpers from "./helpers.ts";
${imports}
${declarations.slice(0, reportSize).join("\n")}`,
    "direct-scan.ts": `${header}
import { ${[...shared].join(",")} } from "./direct.ts";
${imports}
${declarations.slice(reportSize).join("\n")}`,
  };
};
