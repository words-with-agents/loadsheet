import { once, type Files } from "@loadsheet/kit";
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

/** How many relative paths `file` names that are not there; paths that leave its root are not judged. */
const missingReferences = async (files: Files, file: string, destinations: Iterable<string>) => {
  const dir = dirOf(file);
  const at = (path: string) => {
    const resolved = normalPath(dir ? `${dir}/${path}` : path);
    const inside = file.startsWith("~/")
      ? resolved.startsWith("~/")
      : resolved !== ".." && !resolved.startsWith("../");
    return inside ? resolved : undefined;
  };
  const judged = new Set<string>();
  for (const destination of destinations) {
    const path = linkPath(destination);
    const resolved = path && at(path);
    if (resolved) judged.add(resolved);
  }
  const found = await Promise.all([...judged].map((path) => files.exists(path)));
  return found.filter((exists) => !exists).length;
};

/** One Markdown scan of a text: its dated prompt patterns and the link targets it names. */
const scanned = (source: string) => {
  const { prose, destinations } = scanMarkdown(source);
  return { dated: datedPrompt(source, prose), destinations };
};

/**
 * What loadsheet keeps of a skill's or instruction file's text, from one Markdown scan: its dated
 * prompt patterns and how many relative paths it names that are missing, as counts.
 */
export const promptScan = async (
  files: Files,
  file: string,
  source: string,
): Promise<Pick<Item, "dated" | "missingReferences">> => {
  const { dated, destinations } = once(files, scanned, source);
  const missing = await missingReferences(files, file, destinations);
  return { ...dated, ...(missing ? { missingReferences: missing } : {}) };
};
