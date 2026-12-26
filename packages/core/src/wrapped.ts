import type { WrappedData } from "./wrapped/types.ts";
import { NO_REPOSITORY } from "./usage-view.ts";
import { harnessName } from "./summary.ts";

// loadsheet Wrapped: its data, the copy of it that is safe to share, and the fixes its doctor lists.

export { wrappedData } from "./wrapped/data.ts";
export { cellUsd, PRICES } from "./wrapped/usage.ts";
export type { ModelPrice, PriceTable, WrappedData, WrappedOptions } from "./wrapped/types.ts";

/** What a shared card calls a project that is not known to be public. */
export const PRIVATE_PROJECT = "private project";

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/**
 * Wrapped data to share outside the machine: every project not known to be public renamed
 * `private project`, wherever its name appears, and only public projects' favicons kept.
 */
export const shareableWrapped = (data: WrappedData): WrappedData => {
  const hidden = data.projects
    .filter((project) => project.public !== true && project.project !== NO_REPOSITORY)
    .map((project) => project.project)
    .sort((a, b) => b.length - a.length);
  const shown = new Set(data.projects.filter((p) => p.public === true).map((p) => p.project));
  const copy: WrappedData = {
    ...data,
    projects: data.projects.map((project) =>
      project.public === true || project.project === NO_REPOSITORY
        ? project
        : { ...project, project: PRIVATE_PROJECT },
    ),
    ...(data.favicons
      ? {
          favicons: Object.fromEntries(
            Object.entries(data.favicons).filter(([project]) => shown.has(project)),
          ),
        }
      : {}),
  };
  if (hidden.length === 0) return copy;
  const pattern = new RegExp(hidden.map(escapeRegExp).join("|"), "gu");
  // Renaming a project changes text only, so the JSON is still the WrappedData it was.
  return JSON.parse(JSON.stringify(copy).replace(pattern, PRIVATE_PROJECT)) as WrappedData;
};

/** One fix the Wrapped doctor lists, with the tokens per chat it saves when it saves any. */
export interface WrappedFix {
  kind: "hide-unused" | "shorten-descriptions" | "hide-manual-only" | "fit-list" | "keep-year";
  count?: number;
  saves?: number;
}

/** The headline harness's fixes, the biggest saving first, then its settings. */
export const wrappedFixes = (
  data: WrappedData,
  harness = data.derived.headlineHarness,
): WrappedFix[] => {
  const back = harness ? data.derived.perHarness[harness]?.contextBack : undefined;
  if (!harness || !back) return [];
  const rows: WrappedFix[] = [];
  const remove = back.removeUnused;
  const trim = back.trimDescriptions;
  const manual = data.doctor.perHarness
    .find((doc) => doc.harness === harness)
    ?.breakdown.find((row) => row.rule === "manual-only");
  if (remove.items) rows.push({ kind: "hide-unused", count: remove.items, saves: remove.tokens });
  if (trim.items)
    rows.push({
      kind: "shorten-descriptions",
      count: trim.items,
      ...(trim.tokens > 0 ? { saves: trim.tokens } : {}),
    });
  if (manual?.items)
    rows.push({ kind: "hide-manual-only", count: manual.items, saves: manual.tokens });
  rows.sort((a, b) => (b.saves ?? 0) - (a.saves ?? 0));
  const settings = data.doctor.settingsFixes.filter((fix) => fix.harness === harness);
  const invisible = settings.filter((fix) => fix.rule === "invisible-skill").length;
  if (invisible) rows.push({ kind: "fit-list", count: invisible });
  if (settings.some((fix) => fix.rule === "short-history")) rows.push({ kind: "keep-year" });
  return rows;
};

/** Tokens as the Wrapped page writes them: `6.7k`, `1.2M`, `120B`. */
const short = (n: number) =>
  n >= 1e9
    ? `${(n / 1e9).toFixed(n >= 1e11 ? 0 : 1).replace(/\.0$/u, "")}B`
    : n >= 1e6
      ? `${(n / 1e6).toFixed(1).replace(/\.0$/u, "")}M`
      : n >= 1000
        ? `${(n / 1000).toFixed(n >= 1e5 ? 0 : 1).replace(/\.0$/u, "")}k`
        : String(Math.round(n));

const FIX_TITLE: Record<WrappedFix["kind"], (count: number) => string> = {
  "hide-unused": (n) => `Hide ${n} unused skills`,
  "shorten-descriptions": (n) => `Shorten ${n} long descriptions`,
  "hide-manual-only": (n) => `Hide ${n} manual-only skills from the model`,
  "fit-list": (n) => `Fit ${n} skills cut from the list`,
  "keep-year": () => "Keep chats for a year",
};

/** The prompt the doctor's button copies: one line per fix, for the person's agent to apply. */
export const fixPrompt = (data: WrappedData, harness = data.derived.headlineHarness): string =>
  [
    `Apply these loadsheet fixes to my ${harnessName(harness ?? "")} setup. Run \`npx loadsheet --json\` to get the exact edits.`,
    ...wrappedFixes(data, harness).map(
      (fix) =>
        `- ${FIX_TITLE[fix.kind](fix.count ?? 0)}${fix.saves ? ` (saves ${short(fix.saves)} tokens per chat)` : ""}`,
    ),
  ].join("\n");
