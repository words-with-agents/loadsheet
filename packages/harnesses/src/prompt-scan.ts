import type { Files } from "@loadsheet/kit";
import type { Item } from "@loadsheet/schema";
import { fromMarkdown } from "mdast-util-from-markdown";
import { datedPrompt } from "./dated-prompt.ts";
import { dirOf, normalPath } from "./dirs.ts";

type Root = ReturnType<typeof fromMarkdown>;
type Nodes = Root | Root["children"][number];

/** A relative path in inline code: a folder, a `/`, and a file name with an extension. */
const CODE_PATH = /^(?:\.\.?\/)*[\w.-]+(?:\/[\w.@+-]+)*\/[\w@+-][\w.@+-]*\.[A-Za-z\d]+$/u;
/** A first segment such as `example.com`: a host, not a folder. */
const HOST = /^[a-z\d-]+(?:\.[a-z\d-]+)+$/iu;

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

/**
 * The relative paths a Markdown file names outside code blocks: link, image and definition
 * targets, which are relative to the file, and inline code that reads as a path. Inline code is
 * also how a file names a path in the user's project, so it counts only when its first folder is
 * next to the file.
 */
const namedPaths = (tree: Root) => {
  const links = new Set<string>();
  const code = new Set<string>();
  const pending: Nodes[] = [tree];
  while (pending.length) {
    const node = pending.pop()!;
    if (node.type === "link" || node.type === "image" || node.type === "definition") {
      const path = linkPath(node.url);
      if (path) links.add(path);
    } else if (node.type === "inlineCode") {
      const first = node.value.split("/").find((segment) => !/^\.\.?$/u.test(segment))!;
      if (CODE_PATH.test(node.value) && !HOST.test(first)) code.add(node.value);
    }
    if ("children" in node) pending.push(...node.children);
  }
  return { links, code };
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
  const { links, code } = namedPaths(tree);
  const judged = new Set([...links].flatMap((path) => at(path) ?? []));
  for (const path of code) {
    const segments = path.split("/");
    const head = at(
      segments.slice(0, segments.findIndex((s) => !/^\.\.?$/u.test(s)) + 1).join("/"),
    );
    const full = at(path);
    if (head && full && (await files.exists(head))) judged.add(full);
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
