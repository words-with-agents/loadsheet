import type { Files } from "@loadsheet/kit";
import type { Item } from "@loadsheet/schema";
import { fromMarkdown } from "mdast-util-from-markdown";
import { datedPrompt } from "./dated-prompt.ts";
import { dirOf, normalPath } from "whohosts/paths";

type Root = ReturnType<typeof fromMarkdown>;
type Nodes = Root | Root["children"][number];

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

/** Relative Markdown link and image destinations, with the first definition for each reference. */
const namedPaths = (tree: Root) => {
  const destinations = new Set<string>();
  const definitions = new Map<string, string>();
  const references = new Set<string>();
  const pending: Nodes[] = [tree];
  while (pending.length) {
    const node = pending.pop()!;
    if (node.type === "link" || node.type === "image") destinations.add(node.url);
    else if (node.type === "linkReference" || node.type === "imageReference")
      references.add(node.identifier);
    else if (node.type === "definition" && !definitions.has(node.identifier))
      definitions.set(node.identifier, node.url);
    if ("children" in node) {
      for (let index = node.children.length - 1; index >= 0; index--)
        pending.push(node.children[index]!);
    }
  }
  for (const reference of references) {
    const destination = definitions.get(reference);
    if (destination !== undefined) destinations.add(destination);
  }
  return destinations;
};

/** How many relative paths `file` names that are not there; paths that leave its root are not judged. */
const missingReferences = async (files: Files, file: string, tree: Root) => {
  const dir = dirOf(file);
  const at = (path: string) => {
    const resolved = normalPath(dir ? `${dir}/${path}` : path);
    const inside = file.startsWith("~/")
      ? resolved.startsWith("~/")
      : resolved !== ".." && !resolved.startsWith("../");
    return inside ? resolved : undefined;
  };
  const judged = new Set<string>();
  for (const destination of namedPaths(tree)) {
    const path = linkPath(destination);
    const resolved = path && at(path);
    if (resolved) judged.add(resolved);
  }
  const found = await Promise.all([...judged].map((path) => files.exists(path)));
  return found.filter((exists) => !exists).length;
};

/**
 * What loadsheet keeps of a skill's or instruction file's text, from one Markdown parse: its dated
 * prompt patterns and how many relative paths it names that are missing, as counts.
 */
export const promptScan = async (
  files: Files,
  file: string,
  source: string,
): Promise<Pick<Item, "dated" | "missingReferences">> => {
  const tree = fromMarkdown(source);
  const missing = await missingReferences(files, file, tree);
  return { ...datedPrompt(source, tree), ...(missing ? { missingReferences: missing } : {}) };
};
