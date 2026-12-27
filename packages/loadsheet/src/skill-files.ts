// Each skill's SKILL.md and the files of its folder, for the Skills page that `loadsheet --ui` serves on 127.0.0.1.
// They are read when the page asks for them and are never written anywhere: not into the Report,
// the cache, `--json`, a share link or a `build` folder.
import { constants, type Dirent, type Stats } from "node:fs";
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { harnesses } from "@loadsheet/harnesses";
import { machineItems } from "@loadsheet/kit/node";
import type { Report } from "@loadsheet/schema";

/** One file of a skill's folder. */
interface SkillFile {
  /** Its path inside the folder, with `/` separators. */
  path: string;
  /** Its size in bytes. */
  size: number;
  /** Its text; absent for a binary file, or one over MAX_FILE or past MAX_TOTAL. */
  text?: string;
  /** Set on a file that is not text. */
  binary?: true;
}

/** A skill's folder: its files in path order, and how many more it holds than were listed. */
export interface SkillFolder {
  files: SkillFile[];
  /**
   * Files not listed: 0 when every file is, else at least 1. The walk stops at the first file past
   * MAX_FILES and counts only the files of the folders it had already listed, so this is a lower
   * bound.
   */
  more: number;
}

/**
 * Each skill's main file as text: SKILL.md, or a flat skill's one file. Keyed by the Line path the
 * Report gives the skill (`~/...`, or a path in the project).
 */
export type SkillMains = Record<string, string>;

/** A file larger than this is listed without its text. */
const MAX_FILE = 256 * 1024;
/**
 * Files listed per skill; past them the walk stops, and `more` says some are left.
 * @internal
 */
export const MAX_FILES = 200;
/** Text read for one answer, so a huge folder cannot hold the page up. */
const MAX_TOTAL = 32 * 1024 * 1024;
const CONCURRENCY = 32;

// Even if every file is text, the batch must fit. Near the cap try one file at a time.
const batchSize = (left: number) => Math.min(CONCURRENCY, Math.max(1, Math.floor(left / MAX_FILE)));

/** The file with its text, when it is small enough, the budget has room and it is not binary. */
const withText = async (file: SkillFile, real: string, left: number): Promise<SkillFile> => {
  if (file.size > MAX_FILE || file.size > left) return file;
  try {
    // Do not follow a link swapped in after the file was checked.
    const body = await readFile(real, { flag: constants.O_RDONLY | constants.O_NOFOLLOW });
    if (body.length !== file.size) return file;
    // A NUL in the first 8 KB is how git tells a binary file.
    if (body.subarray(0, 8192).includes(0)) return { ...file, binary: true };
    return { ...file, text: body.toString("utf8") };
  } catch {
    return file;
  }
};

const skipped = (name: string) => name.startsWith(".") || name === "node_modules";

/** Whether `path` is `root` or inside it. */
const inside = (root: string, path: string) => path === root || path.startsWith(root + sep);

/**
 * The files of `root`, a real path, with links followed only when they stay inside it. Each real
 * folder is walked once, so a link back to a folder above it ends there and links that fan out
 * cannot multiply the work.
 */
const readFolder = async (root: string): Promise<SkillFolder> => {
  let left = MAX_TOTAL;
  const files: SkillFile[] = [];
  const walked = new Set<string>([root]);
  let more = 0;
  const pending: Promise<SkillFile | undefined>[] = [];
  const flush = async () => {
    for (const file of await Promise.all(pending)) {
      if (!file) continue;
      if (files.length === MAX_FILES) more = 1;
      else {
        if (file.text !== undefined) left -= file.size;
        files.push(file);
      }
    }
    pending.length = 0;
  };
  const read = async (path: string, target: string, checked?: Stats) => {
    const stats = checked ?? (await lstat(target).catch(() => undefined));
    if (!stats?.isFile()) return;
    const file = { path: relative(root, path).split(sep).join("/"), size: stats.size };
    return files.length === MAX_FILES ? file : withText(file, target, left);
  };

  const listings = new Map<string, Promise<Dirent[]>>();
  const list = async (real: string): Promise<Dirent[]> => {
    try {
      // A link may have replaced this directory since its parent was listed.
      if (!(await lstat(real)).isDirectory()) return [];
      return await readdir(real, { withFileTypes: true });
    } catch {
      return [];
    }
  };
  // Prefetch only real directories. The sorted walk decides which alias wins.
  const walk = async (dir: string, real: string): Promise<void> => {
    const entries = await (listings.get(real) ?? list(real));
    listings.delete(real);
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (listings.size >= 256) break;
      if (!entry.isDirectory() || skipped(entry.name)) continue;
      const child = join(real, entry.name);
      if (!walked.has(child)) listings.set(child, list(child));
    }
    for (const entry of entries) {
      if (skipped(entry.name)) continue;
      if (more > 0) {
        if (entry.isFile()) more++;
        continue;
      }
      const path = join(dir, entry.name);
      let target = join(real, entry.name);
      let stats;
      if (!entry.isFile()) {
        if (entry.isSymbolicLink()) {
          const resolved = await realpath(target).catch(() => undefined);
          if (!resolved || !inside(root, resolved)) continue;
          target = resolved;
        }
        stats = await lstat(target).catch(() => undefined);
        if (!stats) continue;
        if (stats.isDirectory()) {
          if (!walked.has(target)) {
            walked.add(target);
            await walk(path, target);
          }
          continue;
        }
      }
      // Files in sibling folders can share a batch. Charge them in traversal order.
      pending.push(read(path, target, stats));
      if (pending.length >= Math.min(batchSize(left), MAX_FILES - files.length)) await flush();
    }
  };
  await walk(root, root);
  await flush();
  return { files, more };
};

type Place = { home: string; cwd: string };
const here = (): Place => ({ home: homedir(), cwd: process.cwd() });

/** An Item path (`~/...`, absolute, or in the project) on this machine's disk. */
const onDisk = (at: string, place: Place) =>
  at === "~" || at.startsWith("~/")
    ? join(place.home, at.slice(1))
    : isAbsolute(at)
      ? at
      : resolve(place.cwd, at);

interface Main {
  file: string;
  stats: Stats;
  text: string;
}

/** One installed skill, with its last search text held only by this server. */
interface LocalSkill {
  path: string;
  folder: boolean;
  main?: Main;
}

export type LocalSkills = ReadonlyMap<string, LocalSkill>;

/**
 * Only for a Report just built by createReport. A scoped local line gets its path from the
 * installed item. A fleet line may name another machine's install, so check the local inventory.
 */
export const localSkills = async (
  report: Report,
  place: Place = here(),
  installed?: ReadonlySet<string>,
): Promise<LocalSkills> => {
  const skills = new Map<string, LocalSkill>();
  if (report.mode === "pack") return skills;
  const paths = new Set<string>();
  for (const sheet of report.sheet)
    for (const line of sheet.lines)
      if (line.ref.kind === "skill" && line.scope && line.path) paths.add(line.path);
  if (report.mode === "fleet") {
    if (!installed) {
      const items = await machineItems(harnesses, { ...place, env: process.env });
      installed = new Set(
        items.filter((item) => item.ref.kind === "skill").map((item) => item.path),
      );
    }
    for (const path of paths) if (!installed.has(path)) paths.delete(path);
  }
  const listed = Array.from(paths, (at) => ({ at, path: onDisk(at, place) }));
  for (let i = 0; i < listed.length; i += CONCURRENCY) {
    const batch = listed.slice(i, i + CONCURRENCY);
    const files = await Promise.all(batch.map(({ path }) => stat(path).catch(() => undefined)));
    for (const [index, { at, path }] of batch.entries()) {
      const file = files[index];
      if (file?.isDirectory() || file?.isFile())
        skills.set(at, { path, folder: file.isDirectory() });
    }
  }
  return skills;
};

/** A regular SKILL.md is already inside its folder. Resolve links before consulting the cache. */
const readMain = async (skill: LocalSkill, left: number): Promise<Main | undefined> => {
  let file = skill.folder ? join(skill.path, "SKILL.md") : skill.path;
  let stats;
  try {
    stats = await lstat(file);
    if (stats.isSymbolicLink()) {
      file = await realpath(file);
      if (skill.folder && !inside(await realpath(skill.path), file)) return;
      stats = await lstat(file);
    }
  } catch {
    return;
  }
  if (!stats.isFile() || stats.size > left || stats.size > MAX_FILE) return;
  const cached = skill.main;
  if (
    cached?.file === file &&
    cached.stats.dev === stats.dev &&
    cached.stats.ino === stats.ino &&
    cached.stats.size === stats.size &&
    cached.stats.mtimeMs === stats.mtimeMs &&
    cached.stats.ctimeMs === stats.ctimeMs
  )
    return cached;
  const { text } = await withText({ path: "SKILL.md", size: stats.size }, file, left);
  return text === undefined ? undefined : { file, stats, text };
};

/** Read in parallel, but charge the answer's budget and emit keys in Report order. */
export const readSkillMains = async (
  local: LocalSkills,
  previous?: SkillMains,
): Promise<SkillMains> => {
  let changed = false;
  const mains: SkillMains = {};
  let left = MAX_TOTAL;
  const entries = [...local];
  for (let i = 0; i < entries.length;) {
    const count = batchSize(left);
    const batch = entries.slice(i, i + count);
    i += count;
    const files = await Promise.all(batch.map(([, skill]) => readMain(skill, left)));
    for (const [index, [at, skill]] of batch.entries()) {
      const main = files[index];
      // Another request may have refreshed skill.main since the previous response.
      if (skill.main !== main || previous?.[at] !== main?.text) changed = true;
      if (!main) {
        delete skill.main;
        continue;
      }
      skill.main = main;
      left -= main.stats.size;
      mains[at] = main.text;
    }
  }
  return previous && !changed ? previous : mains;
};

/** A listed skill's folder, or a single file for a flat skill. */
export const readSkillFolder = async (
  local: LocalSkills,
  at: string,
): Promise<SkillFolder | undefined> => {
  const skill = local.get(at);
  if (!skill) return;
  let real, stats;
  try {
    real = await realpath(skill.path);
    stats = await lstat(real);
  } catch {
    return;
  }
  if (skill.folder) return stats.isDirectory() ? readFolder(real) : undefined;
  if (!stats.isFile()) return;
  return {
    files: [
      await withText(
        { path: at.slice(at.lastIndexOf("/") + 1), size: stats.size },
        real,
        MAX_TOTAL,
      ),
    ],
    more: 0,
  };
};
