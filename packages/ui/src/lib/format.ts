/** What follows the last `/`: a path's file name, a slug's last folder, a project's repository. */
export const lastSegment = (path: string) => path.slice(path.lastIndexOf("/") + 1);

/** `github.com/owner/repo`, `owner/repo` or `github.com/owner/repo/tree/main/dir` → `owner/repo[/dir]`. */
export function packSlug(input: string): string | undefined {
  const value = input.trim();
  const host = /^(?:https?:\/\/)?(?:www\.)?github\.com\//i;
  const match = host.test(value)
    ? /^([\w-]+)\/([\w.-]+)(?:\/tree\/[^/\s]+((?:\/[\w.-]+)*))?\/?$/.exec(
        value.replace(host, "").split(/[?#]/, 1)[0]!,
      )
    : /^([\w-]+)\/([\w.-]+)((?:\/[\w.-]+)*)\/?$/.exec(value);
  if (!match) return;
  const repo = match[2]!.replace(/\.git$/, "");
  const slug = `${match[1]}/${repo}${match[3] ?? ""}`;
  if (slug.split("/").some((part) => !part || part === "." || part === "..")) return;
  return slug;
}

/** The pack page for `owner/repo[/dir]`, by route name, one `slug` segment per folder. */
export const packRoute = (slug: string) => ({ name: "pack", params: { slug: slug.split("/") } });

/** `owner/repo[/dir]` back from a route's `slug` param, the inverse of {@link packRoute}. */
export const routeSlug = (param: string | string[] | undefined) =>
  [param ?? []].flat().filter(Boolean).join("/");

const HARNESS = new Map<string, string>([
  ["claude-code", "Claude Code"],
  ["codex", "Codex"],
  ["opencode", "OpenCode"],
  ["cursor", "Cursor"],
  ["gemini", "Gemini CLI"],
  ["grok", "Grok"],
  ["copilot", "Copilot CLI"],
  ["copilot-chat", "Copilot Chat"],
  ["antigravity", "Antigravity"],
  ["kiro", "Kiro"],
  ["pi", "Pi"],
  ["windsurf", "Windsurf"],
]);
export const harnessName = (h: string) => HARNESS.get(h) ?? h;

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const day = (d: string) => {
  const [, m, dd] = d.split("-");
  return `${Number(dd)} ${MON[Number(m) - 1]}`;
};

/** Rounded en-US counts without loading the locale formatter on the first render. */
export function fmt(n: number): string {
  const rounded = Math.round(n);
  if (Object.is(rounded, -0)) return "-0";
  if (Math.abs(rounded) < 1000) return String(rounded);
  if (!Number.isFinite(rounded)) return Number.isNaN(rounded) ? "NaN" : rounded < 0 ? "-∞" : "∞";
  let digits = String(Math.abs(rounded));
  // String switches to exponential notation at 1e21.
  if (Math.abs(rounded) >= 1e21) {
    const e = digits.indexOf("e");
    digits = digits
      .slice(0, e)
      .replace(".", "")
      .padEnd(Number(digits.slice(e + 1)) + 1, "0");
  }
  let end = digits.length;
  let groups = "";
  while (end > 3) {
    groups = "," + digits.slice(end - 3, end) + groups;
    end -= 3;
  }
  return (rounded < 0 ? "-" : "") + digits.slice(0, end) + groups;
}

export const K = (n: number) =>
  n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k` : String(Math.round(n));

export const plural = (n: number, one: string, many = `${one}s`) =>
  `${fmt(n)} ${n === 1 ? one : many}`;

export const itemName = (id: string) =>
  id.replace(/^(skill|mcp|subagent|instructions|memory):/, "");

/** Each loaded thing is a block in the colour of its kind. */
export type Kind = "mcp" | "instr" | "skill" | "agent";
