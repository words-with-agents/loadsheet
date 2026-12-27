import type { Files } from "@loadsheet/kit";
import { once } from "@loadsheet/kit/primitives";
import type { Item } from "@loadsheet/schema";
import { dirOf, normalPath } from "whohosts/paths";
import { datedPrompt } from "./dated-prompt.ts";
import { scanMarkdown } from "./markdown.ts";

/** A link's target as a relative path, without its fragment; none for a URL, an absolute, `~` or glob path, or a placeholder. */
const linkPath = (url: string) => {
  const path = url.replace(/[#?].*$/su, "");
  if (!path || /^[a-z][a-z\d+.-]*:|^[/\\~]|[*[\]{}<>$]/iu.test(path)) return undefined;
  try {
    return decodeURIComponent(path);
  } catch {
    return undefined;
  }
};

const EMPTY_PATHS: readonly string[] = [];
const NEEDS_NORMALIZATION = /^[a-z]:|^\.(?:\/|$)|\.\.|\/\/|\/\.|\\|\/$/iu;

/** How many relative paths `file` names that are not there; paths that leave its root are not judged. */
const missingReferences = async (
  files: Files,
  file: string,
  relativePaths: readonly string[],
): Promise<number> => {
  const dir = dirOf(file);
  const prefix = dir ? `${dir}/` : "";
  const cleanDir = !NEEDS_NORMALIZATION.test(dir);
  const homeRooted = file.startsWith("~/");
  const judged = new Set<string>();
  for (const path of relativePaths) {
    const rel = path.startsWith("./") ? path.slice(2) : path;
    const resolved =
      cleanDir && rel && !rel.startsWith("/") && !NEEDS_NORMALIZATION.test(rel)
        ? prefix + rel
        : normalPath(prefix + path);
    const inside = homeRooted
      ? resolved.startsWith("~/")
      : resolved !== ".." && !resolved.startsWith("../");
    if (inside) judged.add(resolved);
  }
  if (judged.size === 0) return 0;
  const found = await Promise.all([...judged].map((path) => files.exists(path)));
  let missing = 0;
  for (const exists of found) if (!exists) missing += 1;
  return missing;
};

/** One Markdown scan of a text: its dated prompt patterns and deduplicated relative link paths. */
const scanned = (source: string) => {
  const { prose, destinations } = scanMarkdown(source);
  const relativeSet = new Set<string>();
  for (const destination of destinations) {
    const path = linkPath(destination);
    if (path) relativeSet.add(path);
  }
  return {
    dated: datedPrompt(source, prose),
    relativePaths: relativeSet.size ? [...relativeSet] : EMPTY_PATHS,
  };
};

const missingByScan = new WeakMap<object, Map<string, Promise<number>>>();

/**
 * What loadsheet keeps of a skill's or instruction file's text, from one Markdown scan: its dated
 * prompt patterns and how many relative paths it names that are missing, as counts.
 */
export const promptScan = async (
  files: Files,
  file: string,
  source: string,
): Promise<Pick<Item, "dated" | "missingReferences">> => {
  const { dated, relativePaths } = once(files, scanned, source);
  if (relativePaths.length === 0) return dated;
  let pending: Promise<number>;
  const scanKey = (files as { readonly once?: object }).once;
  if (scanKey && (file.startsWith("~/") || file.startsWith("/"))) {
    let byFile = missingByScan.get(scanKey);
    if (!byFile) missingByScan.set(scanKey, (byFile = new Map()));
    let cached = byFile.get(file);
    if (!cached) {
      cached = missingReferences(files, file, relativePaths);
      byFile.set(file, cached);
    }
    pending = cached;
  } else {
    pending = missingReferences(files, file, relativePaths);
  }
  const missing = await pending;
  return missing ? { ...dated, missingReferences: missing } : dated;
};
