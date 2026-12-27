// What installed a skill folder, from the records the installers leave behind. Reads files only;
// it never runs fleetrc or the skills CLI.
import type { Files } from "@loadsheet/kit";
import { isRecord, once } from "@loadsheet/kit/primitives";
import type { ManagedBy } from "@loadsheet/schema";
import { parseJson } from "./json.ts";

/** What installed one entry and where it came from. */
export interface Manager {
  readonly managedBy: ManagedBy;
  /** A fleetrc source or the skills CLI's `owner/repo`. */
  readonly pack?: string;
}

/** The file fleetrc writes in every folder it links skills into. */
export const FLEETRC_MANIFEST = ".fleetrc-manifest.json";
/** The skills CLI's global lock: `$XDG_STATE_HOME/skills/` or `~/.agents/`. */
export const SKILLS_LOCK = ".skill-lock.json";

/** Where the skills CLI keeps its global lock, given the home directory and the environment. */
export const skillsLockPath = (home: string, env: Readonly<Record<string, string | undefined>>) => {
  const state = env.XDG_STATE_HOME?.trim();
  return state
    ? `${state.replace(/\/+$/u, "")}/skills/${SKILLS_LOCK}`
    : `${home}/.agents/${SKILLS_LOCK}`;
};

/** A fleetrc source id, as fleetrc's manifest allows it: one word, never a path. */
const FLEETRC_SOURCE = /^(?=.{1,128}$)[a-z\d][a-z\d._-]*$/iu;
/** A source the skills CLI fetched, such as `owner/repo` or `vercel/.github`: one or two words, neither of them `.` or `..`. */
const SKILLS_SOURCE = /^(?=.{1,128}$)(?!\.{1,2}(?:\/|$))[\w.-]+(?:\/(?!\.{1,2}$)[\w.-]+)?$/u;
/** The source types the skills CLI writes for what it fetched; `local` and anything else is taken for a path on this machine. */
const FETCHED = new Set(["github", "gitlab", "git", "well-known", "download"]);

const EMPTY_LINKS: ReadonlyMap<string, string> = new Map();

const parseFleetrcLinks = (text: string): ReadonlyMap<string, string> => {
  const manifest = parseJson(text);
  if (!isRecord(manifest) || manifest.version !== 1 || !isRecord(manifest.links))
    return EMPTY_LINKS;
  const links = new Map<string, string>();
  for (const [name, link] of Object.entries(manifest.links)) {
    if (isRecord(link) && typeof link.source === "string") links.set(name, link.source);
  }
  return links;
};

/** Name to source, for the links fleetrc's manifest says it made in `dir`. */
const fleetrcLinks = async (files: Files, dir: string) => {
  const text = await files.text(`${dir}/${FLEETRC_MANIFEST}`);
  return text === undefined ? EMPTY_LINKS : once(files, parseFleetrcLinks, text);
};

const EMPTY_LOCKED: ReadonlyMap<string, string | undefined> = new Map();

const parseLockedSkills = (text: string): ReadonlyMap<string, string | undefined> => {
  const lock = parseJson(text);
  if (!isRecord(lock) || typeof lock.version !== "number" || lock.version < 3) return EMPTY_LOCKED;
  if (!isRecord(lock.skills)) return EMPTY_LOCKED;
  const skills = new Map<string, string | undefined>();
  for (const [name, entry] of Object.entries(lock.skills)) {
    // A local source is a path on this machine, whatever it looks like; a URL may carry credentials.
    const fetched =
      isRecord(entry) && typeof entry.sourceType === "string" && FETCHED.has(entry.sourceType);
    const source = fetched && typeof entry.source === "string" ? entry.source : "";
    skills.set(name, SKILLS_SOURCE.test(source) ? source : undefined);
  }
  return skills;
};

const lockedByFiles = new WeakMap<Files, Promise<ReadonlyMap<string, string | undefined>>>();

/** Name to source, for the skills the skills CLI's lock (version 3 or later) records; a source that is not an identifier is left out. */
const lockedSkills = (files: Files): Promise<ReadonlyMap<string, string | undefined>> => {
  let pending = lockedByFiles.get(files);
  if (!pending) {
    pending = (async () => {
      // The XDG lock wins, the way the CLI reads it when XDG_STATE_HOME is set.
      let lockPath: string | undefined;
      for (const path of files.paths) {
        if (!path.endsWith(`/${SKILLS_LOCK}`)) continue;
        if (path.endsWith(`/skills/${SKILLS_LOCK}`)) {
          lockPath = path;
          break;
        }
        lockPath ??= path;
      }
      if (lockPath === undefined) return EMPTY_LOCKED;
      const text = await files.text(lockPath);
      return text === undefined ? EMPTY_LOCKED : once(files, parseLockedSkills, text);
    })();
    lockedByFiles.set(files, pending);
  }
  return pending;
};

/**
 * Who manages each entry of the folder `dir` (keyed as `files` keys it): fleetrc when its manifest
 * there records the entry, the skills CLI when its lock does and `dir` is a skills folder, the user
 * by hand otherwise.
 */
export const readManagers = async (
  files: Files,
  dir: string,
): Promise<(name: string) => Manager> => {
  // The skills CLI installs skill folders only; its lock says nothing of commands or subagents.
  const [links, locked] = await Promise.all([
    fleetrcLinks(files, dir),
    dir.endsWith("/skills") ? lockedSkills(files) : Promise.resolve(EMPTY_LOCKED),
  ]);
  return (name) => {
    const fleetrc = links.get(name);
    const managedBy = fleetrc !== undefined ? "fleetrc" : locked.has(name) ? "skills" : "hand";
    const pack =
      fleetrc === undefined ? locked.get(name) : FLEETRC_SOURCE.test(fleetrc) ? fleetrc : undefined;
    return pack === undefined ? { managedBy } : { managedBy, pack };
  };
};
