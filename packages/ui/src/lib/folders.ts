import { type Ref, type ShallowRef, computed, shallowRef, watch } from "vue";
import type { FileSource } from "./skills";

/*
  Each skill's SKILL.md and the files of its folder. Only `loadsheet --ui` serves them, from the machine's disk to the
  page on 127.0.0.1: every SKILL.md at once for search, a folder when its row opens. A built or shared report has
  none, and the Skills page then lists the skills without their files.
*/

/** One file of a skill's folder, as the CLI's `skill-files.json` sends it. */
interface FolderFile {
  /** Its path inside the folder, with `/` separators. */
  path: string;
  /** Its size in bytes. */
  size: number;
  /** Its text; absent for a binary file or one too large to send. */
  text?: string;
  /** Set on a file that is not text. */
  binary?: true;
}
export interface Folder {
  files: FolderFile[];
  /** Set when the CLI stopped at its file limit: at least this many files go unlisted. */
  more: number;
}
export type MainsState =
  | { state: "loading" }
  /** Each skill's SKILL.md, by its Line path. */
  | { state: "ok"; mains: Record<string, string> }
  /** The page was not served by `loadsheet --ui`. */
  | { state: "none" };

export type FolderState =
  | { state: "loading" }
  | { state: "ok"; folder: Folder }
  /** The skill is not on this machine, or the server could not be reached. */
  | { state: "gone" };

/** The CLI's `skill-files.json`, in the shape its caller names; the CLI that serves it is this page's own. */
async function json<T>(url: string, cache: RequestCache): Promise<T> {
  const res = await fetch(url, { cache });
  if (!res.ok || !res.headers.get("content-type")?.includes("json")) throw new Error();
  return res.json();
}

const mains = shallowRef<MainsState>({ state: "loading" });
let asked = false;

/** Every skill's SKILL.md, asked for once the first time a page needs them; call it only in the browser. */
export function useSkillMains() {
  if (!asked) {
    asked = true;
    json<Record<string, string>>("skill-files.json", "no-cache")
      .then((m) => (mains.value = { state: "ok", mains: m }))
      .catch(() => (mains.value = { state: "none" }));
  }
  return mains;
}

const folders = new Map<string, ShallowRef<FolderState>>();

/** One skill's whole folder: asked for the first time it is wanted, and again after a failure. */
function fetchFolder(path: string) {
  const had = folders.get(path);
  if (had && had.value.state !== "gone") return had;
  const state = shallowRef<FolderState>({ state: "loading" });
  folders.set(path, state);
  json<Folder>(`skill-files.json?path=${encodeURIComponent(path)}`, "no-store")
    .then((f) => (state.value = { state: "ok", folder: f }))
    .catch(() => (state.value = { state: "gone" }));
  return state;
}

/**
  The folder of the skill whose row is open, once `ready` says a server sends files. It asks each time a row opens,
  never while it stays open, so a failure settles on `gone` until the row is opened again.
*/
export function useOpenFolder(path: Ref<string | undefined>, ready: Ref<boolean>) {
  const at = shallowRef<ShallowRef<FolderState>>();
  watch(
    [path, ready],
    ([p, on], before) => {
      const opened = p !== before[0];
      if (!p || !on) at.value = undefined;
      else if (opened || !at.value) at.value = fetchFolder(p);
    },
    { immediate: true },
  );
  return computed(() => at.value?.value);
}

/** The main file of a skill: SKILL.md, or the one file of a flat skill. */
const mainFile = (folder: Folder) =>
  folder.files.find((f) => f.path === "SKILL.md") ??
  (folder.files.length === 1 ? folder.files[0] : undefined);

/** A skill's folder for `components/SkillFiles.vue`: every text came with it, and there is nowhere else to read it. */
export function folderSource(
  path: string,
  folder: Folder,
  skill: { name: string; tokens: number },
): FileSource {
  const main = mainFile(folder);
  return {
    id: path,
    label: `Files in ${skill.name}`,
    files: folder.files,
    more: folder.more,
    skills: main ? [{ dir: "", main: main.path, tokens: skill.tokens, long: false }] : [],
    first: (main ?? folder.files[0])?.path,
  };
}
