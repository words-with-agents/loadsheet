import type { Files } from "@loadsheet/kit";
import { once, sha256 } from "@loadsheet/kit/primitives";
import type { Item, Kind } from "@loadsheet/schema";
import { baseOf, dirOf } from "whohosts/paths";
import { hasPath, mapInventory, plainListedChars } from "./inventory.ts";
import { jsonRecord } from "./json.ts";
import { promptScan } from "./prompt-scan.ts";
import { frontmatterOf, readSkillMd, SKILL_NAME, type SkillMd } from "./skill-md.ts";

/** How a harness lists one entry, which decides what it costs every session. */
export interface PackListing {
  /** The harness id that goes on each item. */
  harness: string;
  /** The description the harness lists for an entry; its frontmatter's when not given. */
  description?(skill: SkillMd): string | undefined;
  /**
   * Characters the harness's listing spends on an entry of this kind, name and frontmatter; when
   * not given, its name and description on one line, as `plainListedChars` counts them.
   */
  listedChars?(name: string, skill: SkillMd, kind: Kind): number;
  /** Override the identity and listing of a SKILL.md without changing plugin commands or agents. */
  skillEntry?(
    folder: string,
    skill: SkillMd,
    source: string,
  ): { name: string; listed: number; modelInvocable: boolean };
}

const PLUGIN_MANIFEST = ".claude-plugin/plugin.json";

const pluginName = async (files: Files) => {
  const manifest = await files.text(PLUGIN_MANIFEST);
  // A manifest that is not JSON names nothing; the folder still counts as a plugin.
  const name = manifest === undefined ? undefined : jsonRecord(manifest)?.name;
  return typeof name === "string" && name ? name : undefined;
};

/**
 * Everything a pack installs: each `SKILL.md` anywhere in it, and, when it is a plugin
 * (`.claude-plugin/plugin.json`), its `commands/*.md` and `agents/*.md`, named `plugin:name`.
 * The pack's own root AGENTS.md and CLAUDE.md are its development instructions, not installed.
 * `installed` names a plugin the harness installed, whose manifest is optional.
 */
export const packInventory = async (
  files: Files,
  listing: PackListing,
  installed?: string,
): Promise<Item[]> => {
  const isPlugin = installed !== undefined || hasPath(files, PLUGIN_MANIFEST);
  const plugin =
    installed ??
    (isPlugin ? ((await pluginName(files)) ?? files.name?.split("/").pop()) : undefined);
  const pack = files.name ?? plugin;
  const qualify = (name: string) => (plugin ? `${plugin}:${name}` : name);

  const entries: { file: string; path: string; kind: Kind; fallback: string }[] = [];
  for (const file of files.paths) {
    if (baseOf(file) === "SKILL.md") {
      const dir = dirOf(file);
      entries.push({
        file,
        path: dir || file,
        kind: "skill",
        fallback: dir ? baseOf(dir) : (pack?.split("/").pop() ?? "skill"),
      });
    } else if (isPlugin && /^(commands|agents)\/[^/]+\.md$/u.test(file)) {
      entries.push({
        file,
        path: file,
        kind: file.startsWith("commands/") ? "skill" : "subagent",
        fallback: baseOf(file).slice(0, -3),
      });
    }
  }

  return mapInventory(entries, async ({ file, path, kind, fallback }) => {
    const source = await files.text(file);
    if (source === undefined) return undefined;
    const skill = once(files, readSkillMd, source);
    const entry =
      baseOf(file) === "SKILL.md" ? listing.skillEntry?.(fallback, skill, source) : undefined;
    // Commands are named after their file; skills and subagents by their frontmatter name, and by
    // their folder or file when that name is not one Claude Code takes.
    const named = skill.name !== undefined && SKILL_NAME.test(skill.name);
    const name =
      entry?.name ?? qualify(named && !file.startsWith("commands/") ? skill.name! : fallback);
    const listed =
      entry?.listed ??
      listing.listedChars?.(name, skill, kind) ??
      plainListedChars(name, skill.description);
    const [digest, scan] = await Promise.all([
      once(files, sha256, source),
      kind === "skill" ? promptScan(files, file, source) : {},
    ]);
    const item: Item = {
      id: `${kind}:${name}`,
      ref: { kind, name },
      harnesses: [listing.harness],
      scope: plugin ? "plugin" : "user",
      managedBy: plugin ? "plugin" : "skills",
      path,
      digest,
      chars: { listed, body: skill.bodyChars },
      modelInvocable: entry?.modelInvocable ?? !skill.disableModelInvocation,
      ...scan,
      ...frontmatterOf(skill),
    };
    if (pack) item.pack = pack;
    const description = listing.description ? listing.description(skill) : skill.description;
    if (description) item.description = description;
    return item;
  });
};
