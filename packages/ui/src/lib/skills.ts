import { setupBudget } from "@loadsheet/core";

/**
  The skill packs loadsheet.dev reviews: each measured at a pinned commit by `apps/site/scripts/skill-packs.ts`, with
  text written for each pack and each comparison.
*/
interface SkillItem {
  name: string;
  /** The skill's folder, relative to the pack; `SKILL.md` for a skill at the pack's root. */
  path: string;
  /** Estimated Claude Code listing tokens; 0 for a skill only a slash command runs. */
  tokens: number;
  listed: number;
  /** Characters in the SKILL.md body, excluding front matter and supporting files. */
  body: number;
  description: string;
}

export const LISTING_NOTE =
  "Estimates for the full Claude Code skill listing. They exclude startup hooks and do not account for descriptions Claude Code may shorten or omit when its listing budget fills.";

export const BODY_NOTE =
  "Characters in SKILL.md bodies, excluding front matter and supporting files.";
export interface SkillPack {
  /** `owner/repo[/dir]`. */
  slug: string;
  title: string;
  by: string;
  /** `owner/repo` on GitHub. */
  repo: string;
  /** The pack's folder inside the repository. */
  dir?: string;
  /** The commit it was measured at. */
  sha: string;
  stars: number;
  pushed: string;
  /** The comparisons it appears in. */
  jobs: string[];
  /** Heaviest first. */
  items: SkillItem[];
  findings: { rule: string; item?: string; evidence: Record<string, number> }[];
}
interface SkillPackCopy {
  what: string;
  pick: string;
  skip: string;
  post: string[];
}
interface SkillCompareCopy {
  title: string;
  sub: string;
  post: string[];
  verdict: { slug: string; line: string }[];
}
export interface SkillCatalog {
  measuredAt: string;
  packs: SkillPack[];
  unmeasured: { slug: string; why: string }[];
  copy: {
    index: { title: string; sub: string };
    packs: Record<string, SkillPackCopy>;
    compare: Record<string, SkillCompareCopy>;
  };
}
/** Every file in a pack's skill folders, paths relative to the pack. */
export interface SkillFiles {
  files: { path: string; size: number; binary?: true }[];
}

/** The budget every bar on these pages is drawn against: a setup's share of a 200k window. */
export const BUDGET = setupBudget().budget;

export const JOBS: Record<string, string> = {
  workflow: "Workflow",
  ui: "UI",
  framework: "Framework",
};

export const packTotals = (p: SkillPack) => {
  const listed = p.items.filter((s) => s.tokens > 0);
  return {
    tokens: listed.reduce((n, s) => n + s.tokens, 0),
    skills: p.items.length,
    listed: listed.length,
    slashOnly: p.items.length - listed.length,
    body: p.items.reduce((n, s) => n + s.body, 0),
  };
};
/** Skills whose description is over the length the expensive-description rule allows. */
const longDescriptions = (p: SkillPack) =>
  p.findings.filter((f) => f.rule === "expensive-description");
/** A pack as the index and the comparisons list it: its totals and how many descriptions run long. */
export const packRow = (p: SkillPack) => ({
  p,
  ...packTotals(p),
  flags: longDescriptions(p).length,
});
const isLong = (p: SkillPack, name: string) =>
  longDescriptions(p).some((f) => f.item === `skill:${name}`);

/** A share of the budget, as the pages print it. */
export const ofBudget = (tokens: number) => {
  const p = (tokens / BUDGET) * 100;
  return p < 1 ? "<1%" : `${Math.round(p)}%`;
};
export const kchars = (n: number) => (n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));

/** The written copy may use `code` and nothing else. */
export const md = (s: string) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/`([^`]+)`/g, "<code>$1</code>");

const inPack = (p: SkillPack, path: string) => (p.dir ? `${p.dir}/${path}` : path);
export const githubUrl = (p: Pick<SkillPack, "repo" | "dir">) =>
  `https://github.com/${p.repo}${p.dir ? `/tree/HEAD/${p.dir}` : ""}`;
/** A file at the commit the pack was measured at. */
const blobUrl = (p: SkillPack, path: string) =>
  `https://github.com/${p.repo}/blob/${p.sha}/${inPack(p, path)}`;
const rawUrl = (p: SkillPack, path: string) =>
  `https://raw.githubusercontent.com/${p.repo}/${p.sha}/${inPack(p, path)}`;

export const skillPackRoute = (slug: string) => ({
  name: "skill-pack",
  params: { slug: slug.split("/") },
});
export const skillCompareRoute = (job: string) => ({ name: "skill-compare", params: { job } });
/** The packs a comparison covers, in the order of its packs. */
export const packsFor = (c: SkillCatalog, job: string) =>
  c.packs.filter((p) => p.jobs.includes(job));

/** SKILL.md's front matter: the part every session reads. */
export const FRONT_MATTER = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;

/** One file the file browser lists. */
export interface SourceFile {
  /** Its path from the root the tree shows, with `/` separators. */
  path: string;
  size: number;
  binary?: true;
  /** Its text, when the source has it already. */
  text?: string;
}
/** What `components/SkillFiles.vue` browses: a pack's repository on GitHub, or one skill's folder on disk. */
export interface FileSource {
  /** Changes when the browser should start over at `first`. */
  id: string;
  label: string;
  files: SourceFile[];
  /** Files past the source's limit, listed nowhere. */
  more?: number;
  /** The skills among the files: each one's folder (`""` at the root), its main file, and its listing cost. */
  skills: { dir: string; main: string; tokens: number; long: boolean }[];
  /**
    Whether a skill listed at 0 tokens is one you call with a slash. A pack's manifest says so; on disk a 0 can also be
    a skill the harness turned off.
  */
  slashOnly?: boolean;
  /** The file open first. */
  first?: string;
  /** Fetches a file the source sent without its text; absent when every text came along. */
  load?: (path: string) => Promise<string>;
  /** Where a file can be read when it can't be shown here. */
  away?: (path: string) => { href: string; label: string };
  /** What the viewer says while `load` runs, and when it fails. */
  loading?: string;
  failed?: string;
}

/** A pack's files for `components/SkillFiles.vue`: each text comes from GitHub at the commit the pack was measured at. */
export function packSource(p: SkillPack, files: SkillFiles): FileSource {
  const skills = p.items.map((s) => {
    const dir = s.path === "SKILL.md" ? "" : s.path;
    const main = dir ? `${dir}/SKILL.md` : "SKILL.md";
    return { dir, main, tokens: s.tokens, long: isLong(p, s.name) };
  });
  return {
    id: p.slug,
    label: "Skill files",
    files: files.files,
    skills,
    slashOnly: true,
    // The heaviest skill's SKILL.md is open when the page loads.
    first: skills[0]?.main,
    load: async (path) => {
      const res = await fetch(rawUrl(p, path));
      if (!res.ok) throw new Error(String(res.status));
      return res.text();
    },
    away: (path) => ({ href: blobUrl(p, path), label: "Open it on GitHub" }),
    loading: "Loading from GitHub…",
    failed: "GitHub didn’t send this file.",
  };
}
