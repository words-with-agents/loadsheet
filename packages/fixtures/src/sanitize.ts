/** Marks every free-text position of a fixture; it must never reach a Scan, a Report or the cache. */
export const CANARY = "CANARY-LS";

/** What length-preserving canary text is made of. One character, so any slice of the text still leaks visibly. */
export const CANARY_FILL = "¤";

/** Canary text exactly `length` UTF-16 code units long (the unit loadsheet counts characters in). */
export function canaryText(length: number): string {
  return CANARY_FILL.repeat(length);
}

export type JsonPath = readonly (string | number)[];

export interface SanitizeContext {
  /** Where the value sits, from the root: object keys and array indices. */
  readonly path: JsonPath;
  /** The same input always gets the same name within one run, and no two inputs share one. */
  readonly pseudonym: (kind: string, input: string) => string;
  /** Sanitizes `value` as if it sat at `path`, under the same policy. */
  readonly sanitize: (value: unknown, path: JsonPath) => unknown;
}

export type Action =
  /** Keep the value as it is, subtree included (enums such as a line's `type`). */
  | "keep"
  /** Replace a string with canary text of its length. */
  | "length"
  /** Replace the whole subtree with the canary (objects whose keys are private, such as tool input). */
  | "opaque"
  /** Replace a string with a stable invented name, `${kind}-${n}`. */
  | { readonly pseudonym: string }
  | ((value: unknown, context: SanitizeContext) => unknown);

export interface Policy {
  /**
   * Path pattern to action; the first pattern that matches wins. A pattern is dot-separated
   * segments: a key, `*` for any one key or index, `**` for any number of segments.
   * A value no rule matches is default-denied: strings become the canary, other values recurse.
   */
  readonly rules?: Readonly<Record<string, Action>>;
  /**
   * Object keys to keep, wherever they sit. A key can hold data (a session id, a file name, an
   * environment variable), so every other key becomes a `key-N` pseudonym. A key that a rule
   * pattern names is kept too. Rules match the original keys.
   */
  readonly keys?: readonly string[];
}

const GENERATED_KEY = /^key-\d+$/;

interface Rule {
  order: number;
  action: Action;
}

interface RuleNode {
  children: Map<string, RuleNode>;
  wildcard?: RuleNode;
  rule?: Rule;
}

function compileRecursive(segments: string[]): (path: JsonPath) => boolean {
  const match = (s: number, p: number, path: JsonPath): boolean => {
    if (s === segments.length) return p === path.length;
    const segment = segments[s]!;
    if (segment === "**") {
      for (let skip = p; skip <= path.length; skip += 1) if (match(s + 1, skip, path)) return true;
      return false;
    }
    if (p === path.length) return false;
    return (segment === "*" || segment === String(path[p])) && match(s + 1, p + 1, path);
  };
  return (path) => match(0, 0, path);
}

// A literal and a wildcard can both match. Policy order decides which action wins.
function lookup(node: RuleNode, path: JsonPath, index: number): Rule | undefined {
  if (index === path.length) return node.rule;
  const child = node.children.get(String(path[index]));
  const exact = child && lookup(child, path, index + 1);
  const wildcard = node.wildcard && lookup(node.wildcard, path, index + 1);
  return wildcard && (!exact || wildcard.order < exact.order) ? wildcard : exact;
}

export interface Sanitizer {
  sanitize(value: unknown): unknown;
  /** Sanitizes each line; blank lines, line endings and the line count are kept, a non-JSON line becomes the canary. */
  sanitizeJsonl(text: string): string;
}

/** One run: pseudonyms are shared by every value it sanitizes. */
export function createSanitizer(policy: Policy = {}): Sanitizer {
  const root: RuleNode = { children: new Map() };
  const recursive: (Rule & { matches: (path: JsonPath) => boolean })[] = [];
  const keptKeys = new Set(policy.keys);
  for (const [order, [pattern, action]] of Object.entries(policy.rules ?? {}).entries()) {
    const segments = pattern === "" ? [] : pattern.split(".");
    for (const segment of segments) {
      if (segment !== "" && segment !== "*" && segment !== "**") keptKeys.add(segment);
    }
    if (segments.includes("**")) {
      recursive.push({ order, action, matches: compileRecursive(segments) });
      continue;
    }
    let node = root;
    for (const segment of segments) {
      if (segment === "*") {
        node = node.wildcard ??= { children: new Map() };
      } else {
        let child = node.children.get(segment);
        if (!child) node.children.set(segment, (child = { children: new Map() }));
        node = child;
      }
    }
    node.rule = { order, action };
  }
  const actionFor = (path: JsonPath) => {
    const rule = lookup(root, path, 0);
    for (const candidate of recursive) {
      if (rule && candidate.order >= rule.order) break;
      if (candidate.matches(path)) return candidate.action;
    }
    return rule?.action;
  };
  for (const key of keptKeys) {
    if (GENERATED_KEY.test(key)) {
      throw new Error(`the policy keeps the key ${key}, which a generated key could also be named`);
    }
  }
  const names = new Map<string, Map<string, string>>();
  const taken = new Map<string, string>();

  const pseudonym = (kind: string, input: string): string => {
    let table = names.get(kind);
    if (table === undefined) names.set(kind, (table = new Map()));
    const known = table.get(input);
    if (known !== undefined) return known;
    const name = `${kind}-${table.size + 1}`;
    const owner = taken.get(name);
    if (owner !== undefined) throw new Error(`pseudonym ${name} is already taken by kind ${owner}`);
    taken.set(name, kind);
    table.set(input, name);
    return name;
  };

  const sanitizeAt = (value: unknown, path: JsonPath) => walk(value, [...path]);
  const walk = (value: unknown, path: (string | number)[]): unknown => {
    const action = actionFor(path);
    if (action === "keep") return value;
    if (action === "opaque") return CANARY;
    if (typeof action === "function") {
      return action(value, { path: path.slice(), pseudonym, sanitize: sanitizeAt });
    }
    if (typeof value === "string") {
      if (action === "length") return canaryText(value.length);
      if (action !== undefined) return pseudonym(action.pseudonym, value);
      return CANARY;
    }
    if (Array.isArray(value)) {
      return value.map((item, index) => {
        path.push(index);
        const result = walk(item, path);
        path.pop();
        return result;
      });
    }
    if (typeof value === "object" && value !== null) {
      const result: Record<string, unknown> = {};
      for (const key of Object.keys(value)) {
        const name = keptKeys.has(key) ? key : pseudonym("key", key);
        path.push(key);
        const item = walk((value as Record<string, unknown>)[key], path);
        path.pop();
        if (name === "__proto__") {
          Object.defineProperty(result, name, {
            value: item,
            enumerable: true,
            writable: true,
            configurable: true,
          });
        } else {
          result[name] = item;
        }
      }
      return result;
    }
    return value;
  };

  return {
    sanitize: (value) => walk(value, []),
    sanitizeJsonl: (text) =>
      text
        .split("\n")
        .map((line) => {
          const cr = line.endsWith("\r") ? "\r" : "";
          const body = cr ? line.slice(0, -1) : line;
          if (body.trim() === "") return line;
          let value: unknown;
          try {
            value = JSON.parse(body);
          } catch {
            return CANARY + cr;
          }
          return JSON.stringify(walk(value, [])) + cr;
        })
        .join("\n"),
  };
}

export const sanitize = (value: unknown, policy?: Policy): unknown =>
  createSanitizer(policy).sanitize(value);

export const sanitizeJsonl = (text: string, policy?: Policy): string =>
  createSanitizer(policy).sanitizeJsonl(text);

const EXTENSIONS = [".md", ".json", ".jsonl", ".yaml", ".yml", ".toml", ".txt", ".ts", ".js"];

/**
 * An action for file paths: a home directory becomes `~`, every other segment a `dir-N` pseudonym,
 * and the file name a `file-N` pseudonym. Names in `keep` stay (`SKILL.md`, `.claude`). A file
 * keeps its extension only when `extensions` lists it; any other suffix can be a name.
 */
export function pathPseudonym(
  options: { readonly keep?: readonly string[]; readonly extensions?: readonly string[] } = {},
): Action {
  const keep = new Set(options.keep);
  const extensions = new Set(options.extensions ?? EXTENSIONS);
  return (value, { pseudonym }) => {
    if (typeof value !== "string") return CANARY;
    const separator = value.includes("\\") && !value.includes("/") ? "\\" : "/";
    const home =
      /^(?:\/(?:var\/)?home\/[^/]+|\/Users\/[^/]+|\/root|[A-Za-z]:\\Users\\[^\\]+|~)(?=[/\\]|$)/.exec(
        value,
      );
    const rest = home ? value.slice(home[0].length) : value;
    const segments = rest.split(separator);
    const last = segments.length - 1;
    const mapped = segments.map((segment, index) => {
      if (segment === "" || segment === "." || segment === ".." || keep.has(segment)) {
        return segment;
      }
      if (index < last) return pseudonym("dir", segment);
      const dot = segment.lastIndexOf(".");
      const extension = dot > 0 ? segment.slice(dot) : "";
      return pseudonym("file", segment) + (extensions.has(extension) ? extension : "");
    });
    return (home ? "~" : "") + mapped.join(separator);
  };
}
