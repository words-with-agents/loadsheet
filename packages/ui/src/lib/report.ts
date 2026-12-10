import { managedSource, NO_REPOSITORY, oversizedSubagentModel } from "@loadsheet/core";
import {
  parseReport,
  type Finding,
  type Fix,
  type Line,
  type Report,
  type Sheet,
} from "@loadsheet/schema";
import example from "../../../../examples/report.example.json";
import packExample from "../../../../examples/report.pack.example.json";
import { shareCode } from "./share";
import mattpocock from "../data/pack.mattpocock-skills.json";
import pstack from "../data/pack.pstack.json";

export type { Finding, Line, Report, Sheet };

/** The example the landing page draws, whatever report is open. */
export const exampleReport = parseReport(example);
export interface Pack {
  report: Report;
  title: string;
  by?: string;
}
/**
  Packs this page can show without a server. The two named ones were read from the repositories' own
  plugin manifests and SKILL.md files (names, descriptions and sizes), the way the pack checker will.
*/
export const bundledPacks = {
  "mattpocock/skills": {
    report: parseReport(mattpocock),
    title: "Matt Pocock's skills",
    by: "Matt Pocock",
  },
  "cursor/plugins/pstack": { report: parseReport(pstack), title: "pstack", by: "Lauren Tan" },
  "northwind-ai/agent-skills": { report: parseReport(packExample), title: "agent-skills" },
} as const satisfies Readonly<Record<string, Pack>>;
/** Why a server couldn't read a pack: the `code` of its answer, such as `not-found`, and its message. */
export interface PackError {
  code: string;
  message: string;
}
/** `github.com/owner/repo`, `owner/repo` or `github.com/owner/repo/tree/main/dir` → `owner/repo[/dir]`. */
/** What follows the last `/`: a path's file name, a slug's last folder, a project's repository. */
export const lastSegment = (path: string) => path.slice(path.lastIndexOf("/") + 1);

export function packSlug(input: string): string | undefined {
  const m = input
    .trim()
    .replace(/^https?:\/\//, "")
    .replace(/^github\.com\//, "")
    .match(/^([\w.-]+)\/([\w.-]+)(?:\/tree\/[^/]+((?:\/[\w.-]+)+))?/);
  return m ? `${m[1]}/${m[2]!.replace(/\.git$/, "")}${m[3] ?? ""}` : undefined;
}
/** The pack page for `owner/repo[/dir]`, by route name, one `slug` segment per folder. */
export const packRoute = (slug: string) => ({ name: "pack", params: { slug: slug.split("/") } });
/** `owner/repo[/dir]` back from a route's `slug` param, the inverse of {@link packRoute}. */
export const routeSlug = (param: string | string[] | undefined) =>
  [param ?? []].flat().filter(Boolean).join("/");
/** Tokens a pack adds to every session once installed: what the model is shown before it uses anything. */
export const packTokens = (r: Report) => r.sheet[0]!.lines.reduce((n, l) => n + l.tokens.value, 0);

/**
  How a share link addresses the page: `hash` for a page with a hash router (`<base>#/report?h=…&r=…`), `path` for
  loadsheet.dev's own routes (`<base>report?h=…#r=…`). Either way the report rides in the fragment.
*/
export type ShareForm = "hash" | "path";
/** The page a share link opens: a shared report carries no usage, so Usage and Activity open Setup. */
export const sharePath = (route: { name?: unknown; path: string }, setup: string) =>
  route.name === "usage" || route.name === "activity" ? setup : route.path;

/** A link that opens `r` at `path` (and harness `h`) on the page at `base`; the report rides in the fragment, without its descriptions. */
export async function shareLink(
  r: Report,
  base: string,
  path = "/report",
  h?: string,
  form: ShareForm = "hash",
) {
  const code = await shareCode(r);
  const harness = h ? `h=${encodeURIComponent(h)}` : "";
  return form === "path"
    ? `${base.replace(/\/+$/, "")}${path}${harness ? `?${harness}` : ""}#r=${code}`
    : `${base}#${path}?${harness ? `${harness}&` : ""}r=${code}`;
}

// ─── words ───

const HARNESS: Record<string, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  opencode: "OpenCode",
  cursor: "Cursor",
  gemini: "Gemini CLI",
  grok: "Grok",
  copilot: "Copilot CLI",
  "copilot-chat": "Copilot Chat",
  antigravity: "Antigravity",
  kiro: "Kiro",
  pi: "Pi",
  windsurf: "Windsurf",
};
export const harnessName = (h: string) => HARNESS[h] ?? h;

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
export const day = (d: string) => {
  const [, m, dd] = d.split("-");
  return `${Number(dd)} ${MON[Number(m) - 1]}`;
};
export const fmt = (n: number) => Math.round(n).toLocaleString("en-US");
export const K = (n: number) =>
  n >= 1000 ? `${(n / 1000).toFixed(1).replace(/\.0$/, "")}k` : String(Math.round(n));
export const plural = (n: number, one: string, many = `${one}s`) =>
  `${fmt(n)} ${n === 1 ? one : many}`;

const times = (n: number) => (n === 1 ? "once" : n === 2 ? "twice" : `${fmt(n)} times`);
const list = (xs: string[]) =>
  xs.length > 1 ? `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}` : (xs[0] ?? "");

export const uses = (l: Line) => l.use.byModel + l.use.byUser;
const isUsed = (l: Line) => uses(l) > 0;
/** What a line adds to the average session: its tokens times the share of sessions it was in. */
const perSession = (l: Line) => l.tokens.value * l.exposure.share;
export const itemName = (id: string) =>
  id.replace(/^(skill|mcp|subagent|instructions|memory):/, "");
export const findingName = (f: Finding) =>
  f.item ? itemName(f.item) : (f.pack ?? (f.where[0] ? harnessName(f.where[0].harness) : f.rule));
/** A usage project as the usage table names it: its repository, or "no repository". */
export const projectOf = (project: string) =>
  project !== "unknown" && !project.startsWith("~") && !project.startsWith("/")
    ? project
    : NO_REPOSITORY;
/** A plugin skill is named `pack:skill`; inside its pack the prefix is noise. */
export const shortName = (l: Line) =>
  l.pack && l.ref.name.startsWith(`${l.pack.split("/").pop()}:`)
    ? l.ref.name.slice(l.ref.name.indexOf(":") + 1)
    : l.ref.name;

// ─── kinds: each loaded thing is a block in the colour of its kind ───

export type Kind = "mcp" | "instr" | "skill" | "agent";
/** In the order the map, the legend and the filters show them. */
const KINDS: { id: Kind; many: string }[] = [
  { id: "mcp", many: "MCP servers" },
  { id: "instr", many: "Instruction files" },
  { id: "skill", many: "Skills" },
  { id: "agent", many: "Subagents" },
];
// A memory index is never a line; were one to reach the page, it reads as the instructions it is.
const KIND_OF = {
  mcp: "mcp",
  instructions: "instr",
  skill: "skill",
  subagent: "agent",
  memory: "instr",
} as const;
export const kindOf = (l: Line): Kind => KIND_OF[l.ref.kind];
/**
  Loaded in at least one session and used in none. Instruction files are read, not called, so they never count;
  a pack's lines have no sessions, so nothing in a pack does either.
*/
export const isDead = (l: Line) =>
  l.ref.kind !== "instructions" && l.exposure.sessions > 0 && !isUsed(l);
/** A line's size on the map: the tokens it adds to the average session, or its tokens when there is no history. */
export const costOn = (sheet: Sheet) => (l: Line) =>
  sheet.sessions > 0 ? perSession(l) : l.tokens.value;

export interface Totals {
  /** Every kind with at least one line, with its count and tokens. */
  kinds: { id: Kind; many: string; count: number; tokens: number }[];
  dead: { count: number; tokens: number };
  /** Tokens your setup adds; `total` adds the harness's own, when the report measured it. */
  setup: number;
  harness: number;
  total: number;
}
export function totals(sheet: Sheet): Totals {
  const cost = costOn(sheet);
  const kinds = KINDS.map((k) => {
    const ls = sheet.lines.filter((l) => kindOf(l) === k.id);
    return { ...k, count: ls.length, tokens: ls.reduce((n, l) => n + cost(l), 0) };
  }).filter((k) => k.count);
  const dead = sheet.lines.filter(isDead);
  const setup = kinds.reduce((n, k) => n + k.tokens, 0);
  const total = Math.max(setup, sheet.fixedTokens?.value ?? setup);
  return {
    kinds,
    dead: { count: dead.length, tokens: dead.reduce((n, l) => n + cost(l), 0) },
    setup,
    harness: total - setup,
    total,
  };
}

// ─── findings, in words ───

const RULE: Record<string, string> = {
  "invisible-skill": "Invisible to the model",
  "dead-skill": "Never used",
  "manual-only": "Only you call it",
  "expensive-description": "Long description",
  "dead-pack": "Unused pack",
  duplicate: "Installed twice",
  "heavy-instructions": "Long instructions",
  "dated-prompt": "Prompt written for older models",
  "missing-reference": "Names missing files",
  "heavy-memory": "Long memory index",
  "stale-memory": "Stale memories",
  "heavy-skill": "Long skill loaded often",
  "oversized-subagent": "Large subagent context",
  "pull-waiting": "Woken by pull requests",
  "idle-mcp": "MCP never called",
  "harness-mismatch": "Agent you rarely use",
  drift: "Differs between machines",
  "short-history": "Short history",
  "cache-ttl": "Prompt cache lasts 5 minutes",
  "cache-off": "Prompt cache unused",
  "unparsed-frontmatter": "Frontmatter is not valid YAML",
  "dead-override": "Overrides for unobserved skills",
};
/** A rule a newer loadsheet added still reads as words. */
const ruleName = (rule: string) =>
  RULE[rule] ?? rule.replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase());
const limit = (r: Report, rule: "heavy-instructions" | "expensive-description") =>
  fmt(r.config.rules[rule].maxChars);
const machinesOf = (f: Finding) => list([...new Set(f.where.map((w) => w.machine))]);

/** The one-line reason under a fix, against the limits in `r`'s config. */
export function evidence(f: Finding, r: Report, harness?: string): string {
  const e = f.evidence;
  const n = (k: string) => fmt(e[k] ?? 0);
  switch (f.rule) {
    case "idle-mcp":
      return `Loaded in ${n("sessions")} sessions. The model never called it.`;
    case "dead-pack":
      return `Listed in ${n("sessions")} sessions. None of its ${n("skills")} skills was used.`;
    case "dead-skill":
      return `Listed in ${n("sessions")} sessions. Never used, by the model or by you.`;
    case "heavy-instructions":
      return `${n("chars")} characters, read in ${n("sessions")} sessions.`;
    case "missing-reference": {
      const machines = new Set<string>();
      if (r.mode === "fleet")
        for (const where of f.where)
          if (!harness || where.harness === harness) machines.add(where.machine);
      const locations = machines.size ? ` Affected machines: ${list([...machines])}.` : "";
      const count = plural(e.missing ?? 0, "relative path");
      const reason =
        r.mode === "fleet" && f.where.length > 1
          ? `Up to ${count} missing per copy.`
          : `${count} it names ${e.missing === 1 ? "is" : "are"} not there.`;
      return `${f.item ? `${findingName(f)}: ` : ""}${reason}${locations}`;
    }
    case "dated-prompt":
      return `${f.item ? `${findingName(f)}: ` : ""}${plural(e.pressure ?? 0, "pressure signal")}, ${plural(e.scaffolds ?? 0, "reasoning scaffold")} and ${plural(e.fossils ?? 0, "fossil")} outside code.`;
    case "heavy-memory":
      if (e.oversizedBytes !== undefined)
        return `Up to ${n("oversizedBytes")} bytes on disk. Lines and characters were not measured for indexes over the read cap. Session loads are not verified.`;
      return `${n("lines")} lines and ${n("chars")} characters on disk. Session loads are not verified.`;
    case "heavy-skill":
      return `${f.item ?? "Skill"}: body up to ${n("chars")} characters; ${n("loads")} recorded invocations (loads unverified).`;
    case "oversized-subagent": {
      const model = oversizedSubagentModel(f);
      const type = f.item?.replace(/^subagent:/u, "") ?? "Subagent";
      return `${type}${model ? ` on ${model}` : ""}: ${n("context")} tokens of context a request, in ${n("requests")} requests.`;
    }
    case "pull-waiting":
      return `${n("wakes")} pull-request wakes in ${n("threads")} threads.`;
    case "stale-memory":
      return `${n("stale")} of its ${n("files")} files name a pull request, branch or date and haven't changed in ${n("days")} days.`;
    case "expensive-description":
      return `Its description is ${n("listedChars")} characters and every session reads it. Aim for ${limit(r, "expensive-description")}.`;
    case "manual-only":
      return `You called it ${times(e.byUser ?? 0)}. The model never picked it up.`;
    case "invisible-skill":
      return `Listed without its description in ${n("bare")} of ${n("sessions")} sessions, so the model can't tell when to use it.`;
    case "drift":
      return `${machinesOf(f)} have different copies of it.`;
    case "duplicate":
      return `${n("copies")} copies installed, and every session lists each one.`;
    case "harness-mismatch":
      return "Installed for a coding agent with too few sessions on the affected machines in this report's window.";
    case "short-history":
      if (e.retentionDays !== undefined)
        return `Claude Code deletes transcripts after ${n("retentionDays")} days, so history stops at ${n("days")} days.`;
      return `Only ${n("days")} days and ${n("sessions")} sessions so far, so checks that need a month wait.`;
    case "cache-ttl":
      return `${Math.round(((e.cacheWrite5m ?? 0) / (e.cacheWrite || 1)) * 100)}% of cache writes lasted 5 minutes${f.via ? ` in ${f.via} sessions` : ""}. An estimated ${n("cacheRewrite")} tokens had a chance of reuse with a longer cache.`;
    case "cache-off":
      return `${n("sessions")} sessions sent ${n("tokens")} tokens, and no request read the prompt cache.`;
    case "unparsed-frontmatter": {
      const guidance = e.invalid
        ? "Invalid YAML frontmatter. Correct the YAML in the Markdown file, quoting values that contain a colon followed by a space."
        : "Claude Code and Codex read its frontmatter only after quoting values that hold `: `; strict parsers skip it.";
      const locations = (f.frontmatterFiles ?? []).map(({ path, machine, harness, status }) => {
        const where = machine ? `${harnessName(harness)} on ${machine}` : harnessName(harness);
        return `${path} (${where}; ${status === "invalid" ? "invalid YAML" : "needs lenient parsing"})`;
      });
      return [guidance, ...locations].join(" ");
    }
    case "dead-override":
      return `loadsheet did not see ${findingName(f)}. Check whether it belongs to a project before changing its skillOverrides entry.`;
    default:
      return Object.entries(e)
        .map(([k, v]) => `${k} ${fmt(v)}`)
        .join(" · ");
  }
}

/**
  How a fix reads: the exact command, the setting to add to a file, or, when neither exists, the change in words for
  an agent to make.
*/
export type FixView =
  | { type: "cmd"; text: string }
  | { type: "set"; text: string; file: string }
  | { type: "ask"; text: string; hasCommand?: boolean };
/** @internal */
export function fixView(
  f: Finding,
  r: Report,
  x: Fix | undefined = f.fixes[0],
): FixView | undefined {
  if (!x) return undefined;
  if (f.rule === "stale-memory" && x.action === "shorten")
    return {
      type: "ask",
      hasCommand: !!x.run,
      text: x.run
        ? `Shorten the memory index by removing only references to notes the archive command reports as moved. To locate it, run: ${x.run}`
        : `Shorten ${x.path} by removing only references to notes the archive command reports as moved`,
    };
  if (x.run && f.rule !== "heavy-memory") return { type: "cmd", text: x.run };
  const name = findingName(f);
  if (f.rule === "drift")
    return { type: "ask", text: `Compare the ${name} skill on ${machinesOf(f)} and keep one copy` };
  if (x.set) {
    const text = `${x.set.key}: ${String(x.set.value)}`;
    return { type: "set", text, file: lastSegment(x.path) };
  }
  if (f.rule === "heavy-instructions")
    return {
      type: "ask",
      text: `Shorten ${x.path} to under ${limit(r, "heavy-instructions")} characters`,
    };
  if (f.rule === "heavy-memory") {
    const e = f.evidence;
    const config = r.config.rules["heavy-memory"];
    const maxLines = e.maxLines ?? config.maxLines;
    const maxChars = e.maxChars ?? config.maxChars;
    const over = [
      (e.lines ?? 0) > maxLines && `${fmt(maxLines)} lines`,
      (e.chars ?? 0) > maxChars && `${fmt(maxChars)} characters`,
    ].filter(Boolean);
    const limits =
      e.oversizedBytes === undefined && over.length
        ? over.join(" and ")
        : `${fmt(maxLines)} lines and ${fmt(maxChars)} characters`;
    return {
      type: "ask",
      hasCommand: !!x.run,
      text: x.run
        ? `Shorten the memory index to under ${limits}. To locate it, run: ${x.run}`
        : `Shorten ${x.path} to under ${limits}`,
    };
  }
  if (f.rule === "expensive-description") {
    const managed = managedSource(x);
    const path = !managed && r.mode !== "pack" ? ` in ${x.path}` : "";
    const text = `Shorten the description of the ${name} skill${path} to ${limit(r, "expensive-description")} characters`;
    return {
      type: "ask",
      text: managed
        ? `${text} in ${managed.source}${managed.upstream ? " (or ask its author)" : ""}: ${managed.reason}`
        : text,
    };
  }
  const verb: Partial<Record<Fix["action"], string>> = {
    remove: "Remove",
    dedupe: "Keep one copy of",
    shorten: "Shorten",
  };
  return { type: "ask", text: `${verb[x.action] ?? "Change"} ${x.path}` };
}

export function fixViews(finding: Finding, report: Report): FixView[] {
  if (finding.rule !== "expensive-description") {
    const view = fixView(finding, report);
    return view ? [view] : [];
  }
  const groups = new Map<string, { view: FixView; machines: Set<string> }>();
  for (const fix of finding.fixes) {
    const view = fixView(finding, report, fix);
    if (!view) continue;
    const key = JSON.stringify(view);
    const group = groups.get(key) ?? { view, machines: new Set<string>() };
    if (fix.machine) group.machines.add(fix.machine);
    groups.set(key, group);
  }
  return [...groups.values()].map(({ view, machines }) =>
    view.type === "ask" && machines.size
      ? { ...view, text: `On ${list([...machines])}: ${view.text}` }
      : view,
  );
}

/** The fix as one line for a person or an agent. */
function fixLine(f: Finding, r: Report, fix: Fix) {
  const view = fixView(f, r, fix);
  if (!view) return "";
  return view.type === "set" ? `Set ${view.text} in ${fix.path}` : view.text;
}

/** Why a finding is worth a change, in one sentence for someone who has never counted tokens. */
const WHY: Record<string, string> = {
  "invisible-skill":
    "The model picks a skill by its description, so a skill listed without one is one it can't choose.",
  "dead-skill":
    "Every session lists the skill's name and description for the model, so a skill nobody uses costs tokens in every chat.",
  "dead-pack":
    "Every session lists each of its skills for the model, so a pack nobody uses costs tokens in every chat.",
  "manual-only":
    "The model reads its description in every session and never picks it, so hiding it from the model saves those tokens while you can still call it by name.",
  "expensive-description":
    "Every session reads the whole description, so each character over the limit costs tokens in every chat.",
  duplicate: "Every session lists each copy, so the extra copies cost tokens and add nothing.",
  "heavy-instructions":
    "Every session that loads the file pays for all of it before you type a word.",
  "heavy-memory":
    "The agent can load the index at the start of a session, so a long one costs tokens in each.",
  "stale-memory":
    "Notes about old pull requests, branches or dates can mislead the agent, and the index still pays for them.",
  "heavy-skill": "A skill that runs puts its whole body in the context, every time it runs.",
  "oversized-subagent":
    "Every request a subagent makes resends its whole context, so a large one adds up over many requests.",
  "pull-waiting": "Each update of a watched pull request wakes the agent and starts a paid turn.",
  "idle-mcp":
    "Every session that loads the server pays for its tool list, and the model never called it.",
  "harness-mismatch": "The install adds clutter where the agent sees little or no use.",
  drift: "The copies differ, so the agent behaves differently depending on the machine.",
  "short-history": "The checks that judge use need about a month of sessions to be fair.",
  "cache-ttl":
    "A 5-minute prompt cache can expire between your messages, so the agent pays again to write the same context.",
  "cache-off": "Without the prompt cache, every request pays full price for the whole context.",
};

/** What was found and why it matters, in one line: the rule, the item, the numbers and the reason. */
function foundLine(f: Finding, r: Report): string {
  const why = Object.hasOwn(WHY, f.rule) ? WHY[f.rule] : undefined;
  const tokens = saved(f) ? ` Fixing it saves about ${fmt(saved(f))} tokens per session.` : "";
  return `${ruleName(f.rule)}: ${findingName(f)}. ${evidence(f, r)}${why ? ` ${why}` : ""}${tokens}`;
}

/**
  One prompt for the supplied findings, with a short approval round and every recommended action.
*/
export function agentPrompt(fs: Finding[], r: Report): string {
  const findings = fs.filter((finding) => finding.fixes.length);
  const changes = new Map<
    string,
    { line: string; target: string; machine?: string; findings: Set<number> }
  >();
  findings.forEach((finding, index) => {
    for (const fix of finding.fixes) {
      const line = fixLine(finding, r, fix);
      if (!line) continue;
      const target =
        (finding.rule === "expensive-description" && managedSource(fix)?.source) || fix.path;
      const key = JSON.stringify([line, target, fix.machine]);
      const change = changes.get(key) ?? {
        line,
        target,
        machine: fix.machine,
        findings: new Set(),
      };
      change.findings.add(index);
      changes.set(key, change);
    }
  });
  const shared = new Map<string, { line: string; findings: Set<number>; machines: string[] }>();
  for (const { line, target, machine, findings: matches } of changes.values()) {
    const key = JSON.stringify([line, target, Boolean(machine), [...matches]]);
    const change = shared.get(key) ?? { line, findings: matches, machines: [] };
    if (machine) change.machines.push(machine);
    shared.set(key, change);
  }
  const recommendations = findings.map((): string[] => []);
  let sharedNumber = 0;
  for (const { line, findings: matches, machines } of shared.values()) {
    const [first, ...others] = matches;
    if (first === undefined) continue;
    const label = others.length ? `[A${++sharedNumber}] ` : "";
    const scope = machines.length ? `On ${list(machines)}: ` : "";
    recommendations[first]!.push(`${label}${scope}${line}`);
    for (const index of others)
      recommendations[index]!.push(`Same action as ${label.trimEnd()} under finding ${first + 1}.`);
  }
  return [
    `loadsheet found ${plural(shared.size, "fix", "fixes")} in my agent setup. Walk me through them, then apply the ones I accept.`,
    "",
    "How to do it:",
    "1. Group the findings below into a few questions, five at most, putting similar findings in one. Don't ask about each finding alone.",
    "2. Put every question in one message. Give one recommendation per question and say why. List every action and its target in that recommendation, including dependent edits. Keep actions that depend on each other in the same question, and list shared actions only once.",
    "3. I answer each with keep, skip or change. Wait for my answers. If I ask for a change, show the revised actions and wait for me to accept them.",
    "4. Apply only what I accepted, show each change before you make it, and tell me what changed. Leave what I skipped as it is. Get approval before adding any action that was not accepted.",
    "",
    "A skill, pack or file that an installer manages (skills, fleetrc, a plugin) is changed in its source, or with the installer's own command, not by editing the installed copy: the installer's next update would overwrite that edit. Each fix below already says where.",
    "",
    "Findings:",
    ...findings.map(
      (finding, index) =>
        `${index + 1}. ${foundLine(finding, r)}\n${recommendations[index]!.map((line) => `   Recommended fix: ${line}`).join("\n")}`,
    ),
  ].join("\n");
}

/** Findings about one harness: those that name it, and those that name none. */
const findingsOn = (r: Report, harness: string) =>
  r.findings.filter((f) => !f.where.length || f.where.some((w) => w.harness === harness));
export const isFix = (f: Finding) =>
  f.level !== "info" &&
  (f.fixes.length > 0 || f.rule === "unparsed-frontmatter" || f.rule === "missing-reference");
export const hasOverrideNotes = (r: Report, harness: string) =>
  findingsOn(r, harness).some((f) => f.rule === "dead-override");
/** What a person can act on in one harness, biggest saving first. */
export const fixesOn = (r: Report, harness: string) =>
  findingsOn(r, harness)
    .map((finding) =>
      finding.rule === "expensive-description"
        ? {
            ...finding,
            fixes: finding.fixes.filter(
              (fix) => fix.harnesses === undefined || fix.harnesses.includes(harness),
            ),
          }
        : finding,
    )
    .filter(isFix)
    .sort((a, b) => saved(b) - saved(a));
export const saved = (f: Finding) => f.savesTokens?.value ?? 0;
export const saves = (fs: Finding[]) => fs.reduce((n, f) => n + saved(f), 0);

const SIGNAL: Record<string, string> = {
  listing: "what it lists",
  modelUse: "the model's calls",
  userUse: "your own calls",
  instructions: "instruction files",
  mcp: "MCP servers",
  tokens: "token counts",
};
/** What the report read and what it couldn't, one line each, for the folded coverage note. */
export function coverage(r: Report): string[] {
  const read = r.coverage.filter((c) => c.installed && c.sessions > 0);
  const idle = r.coverage.filter((c) => c.installed && c.sessions === 0);
  const harnesses = (cs: typeof read) => list([...new Set(cs.map((c) => harnessName(c.harness)))]);
  const machines = (cs: typeof read) => list([...new Set(cs.map((c) => c.machine))]);
  const out: string[] = [];
  if (read.length) out.push(`Read ${harnesses(read)} on ${machines(read)}.`);
  for (const c of idle)
    out.push(`${harnessName(c.harness)} on ${c.machine} is installed and had no sessions.`);
  for (const m of r.machines.filter((m) => !m.reachable)) out.push(`${m.name} was unreachable.`);
  for (const s of r.skipped)
    out.push(
      `Skipped ${ruleName(s.rule).toLowerCase()} on ${harnessName(s.harness)}: ${
        s.reason === "missing-signal" && s.missing?.length
          ? `it doesn't record ${list(s.missing.map((m) => SIGNAL[m] ?? m))}.`
          : "not enough sessions yet."
      }`,
    );
  for (const f of r.findings.filter((f) => f.level === "info")) {
    const first = f.where[0];
    const machines =
      f.rule === "dead-override" ? list(f.where.map((where) => where.machine)) : first?.machine;
    const prefix =
      first && !f.frontmatterFiles?.length ? `${harnessName(first.harness)} on ${machines}: ` : "";
    out.push(`${prefix}${evidence(f, r)}`);
  }
  return out;
}
