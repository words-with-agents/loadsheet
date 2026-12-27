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
const propKey = (key: string) => (/^[A-Za-z_$][\w$]*$/.test(key) ? key : quote(key));
const title = (key: string) => key.replace(/(?:^|-)(\w)/g, (_, c: string) => c.toUpperCase());
const unsupported = (node: Node): never => {
  throw new Error("Unsupported schema action or node: " + node.type);
};

// High-cardinality array-element cell readers stay unrolled with monomorphic field access and
// inline extra-key scans; all other loose objects compile to compact table-driven read.looseObj.
const HOT_LOOSE_OBJECTS = new Set([
  "UsageSessionCell",
  "UsageTokenCell",
  "UsageTurnCell",
  "UsageHourCell",
  "UsageToolCell",
  "UsageSkillCell",
  "UsageThreadCell",
  "UsageTitle",
  "UsageActivityCell",
  "UsageAgent",
  "UsageAgentNode",
  "UsageSubagentCell",
  "UsageWakeCell",
  "Line",
  "Ref",
  "Chars",
  "ScanItemsItem",
  "ScanSessionsItem",
  "ScanCellsItem",
]);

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
    function specOf(schema: Node, path: string): string {
      if (schema.type === "array" && !schema.pipe) {
        const item = reader(schema.item!, (names.get(schema) ?? path) + "Item");
        return `[${item}]`;
      }
      return reader(schema, path);
    }

    if (node.pipe) return unsupported(node);
    const expression = (body: string) => declare(name, "(x:unknown) => " + body);
    const predicateName = (action: Node): string => {
      const predicate = Object.entries(checks).find(([, fn]) => fn === action.requirement);
      if (action.type !== "check" || !predicate) return unsupported(action);
      return "checks." + predicate[0];
    };
    const validate = (action: Node) => {
      if (action.type === "length")
        return "if(out.length!==" + quote(action.requirement) + ") read.fail();";
      return "if(!" + predicateName(action) + "(out as never)) read.fail();";
    };
    const finish = (body: string, result = "out", extraActions = actions) => {
      const args = strip ? "value:unknown, strip:read.Strip" : "value:unknown";
      return declare(
        name,
        `(${args}) => {
        ${body}
        ${extraActions.map(validate).join("\n")}
        return ${result};
      }`,
        strip,
      );
    };

    if (node.type === "loose_object" && !HOT_LOOSE_OBJECTS.has(path)) {
      const required: string[] = [];
      const optional: string[] = [];
      for (const [key, entry] of Object.entries(node.entries!)) {
        const child = path + title(key);
        if (entry.type !== "optional") {
          required.push(`${propKey(key)}:${specOf(entry, child)}`);
          continue;
        }
        if (entry.default !== undefined || entry.pipe) return unsupported(entry);
        optional.push(`${propKey(key)}:${specOf(entry.wrapped!, child)}`);
      }
      const predicates = actions.map(predicateName);
      const args = [`{${required.join(",")}}`];
      if (optional.length) args.push(`{${optional.join(",")}}`);
      else if (predicates.length) args.push("undefined");
      if (predicates.length) args.push(`[${predicates.join(",")}]`);
      return declare(name, `/* @__PURE__ */ read.looseObj(${args.join(",")})`, true);
    }

    if (node.type === "loose_object" || node.type === "object") {
      const loose = node.type === "loose_object";
      const validateFields: string[] = [];
      const required: string[] = [];
      const optional: string[] = [];
      for (const [key, entry] of Object.entries(node.entries!)) {
        const field = "row" + access(key);
        const child = path + title(key);
        if (entry.type !== "optional") {
          const parse = invoke(entry, child, field);
          required.push(`${propKey(key)}: ${parse}`);
          validateFields.push(parse + ";");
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
      const init = loose
        ? `let out:read.Row;
           if(strip==="inPlace"){ ${validateFields.join("\n")} out=row; }
           else out={${required.join(",")}};`
        : `const out:read.Row={${required.join(",")}};`;
      const body = `const row=read.object(value);
        ${init}
        ${count ? `let size=${required.length};` : ""}
        ${optional.join("\n")}`;
      const tail = loose
        ? `if(strip!==true){
           let k=0;for(const _ in row)k++;
           if(k!==${count ? "size" : required.length}){
             if(strip==="inPlace")read.stripExtra(row,${quote(Object.keys(node.entries!))});
             else read.copyExtra(row,out);
           }
         }
        return out;`
        : "return out;";
      const args = strip ? "value:unknown, strip:read.Strip" : "value:unknown";
      return declare(
        name,
        `(${args}) => {
        ${body}
        ${actions.map(validate).join("\n")}
        ${tail}
      }`,
        strip,
      );
    }
    if (node.type === "array") {
      const itemNode = node.item!.pipe?.[0] ?? node.item!;
      const itemActions = node.item!.pipe?.slice(1) ?? [];
      if (itemNode.type === "number" && !itemNode.pipe) {
        const lengthChecks: string[] = ["!Array.isArray(value)"];
        const remaining: Node[] = [];
        let descending = false;
        let fixedLength: number | undefined;
        for (const action of actions) {
          if (action.type === "length" && typeof action.requirement === "number") {
            fixedLength = action.requirement;
            lengthChecks.push("value.length!==" + quote(action.requirement));
          } else if (action.type === "check" && action.requirement === checks.wholeRuns) {
            lengthChecks.push("value.length%3!==0");
          } else if (action.type === "check" && action.requirement === checks.descending) {
            descending = true;
          } else {
            remaining.push(action);
          }
        }
        const bad: string[] = ['typeof n!=="number"'];
        if (!itemActions.some((action) => action.type === "integer")) bad.push("Number.isNaN(n)");
        for (const action of itemActions) {
          if (action.type === "integer") bad.push("!Number.isInteger(n)");
          else if (action.type === "min_value") bad.push("n<" + quote(action.requirement));
          else if (action.type === "max_value") bad.push("n>" + quote(action.requirement));
          else return unsupported(action);
        }
        if (descending) bad.push("n>prev");
        const lenExpr = fixedLength !== undefined ? quote(fixedLength) : "len";
        const body = `if(${lengthChecks.join("||")}) return read.fail();
          ${fixedLength !== undefined ? "" : "const len=value.length;"}
          const out:number[]=strip==="inPlace"?value:Array<number>(${lenExpr});
          ${descending ? "let prev=Infinity;" : ""}
          for(let i=0;i<${lenExpr};i++){
            const n:unknown=value[i];
            if(${bad.join("||")}) return read.fail();
            if(strip!=="inPlace")out[i]=n;
            ${descending ? "prev=n;" : ""}
          }`;
        return finish(body, "out", remaining);
      }
      const item = reader(node.item!, path + "Item");
      return finish(`const out=read.array(value,${item},strip);`);
    }
    if (node.type === "strict_tuple") {
      strip = true;
      const items = node.items!.map((n, i) => invoke(n, path + i, `value[${i}]`));
      return finish(`if(!Array.isArray(value)||value.length!==${items.length}) return read.fail();
        const out=strip==="inPlace"?value:[];
        ${items.map((item, i) => `out[${i}]=${item};`).join("\n")}`);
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
import * as helpers from "./helpers.ts";
${imports}
// Inlined from valibot's ISO_TIMESTAMP_REGEX so direct readers have zero valibot dependency.
const ISO_TIMESTAMP_REGEX =
  /^\\d{4}-(?:0[1-9]|1[0-2])-(?:[12]\\d|0[1-9]|3[01])[T ](?:0\\d|1\\d|2[0-3])(?::[0-5]\\d){2}(?:\\.\\d{1,9})?(?:Z| ?[+-](?:0\\d|1\\d|2[0-3])(?::?[0-5]\\d)?)$/u;
${declarations.slice(0, reportSize).join("\n")}`,
    "direct-scan.ts": `${header}
import { ${[...shared].join(",")} } from "./direct.ts";
${imports}
${declarations.slice(reportSize).join("\n")}`,
  };
};
