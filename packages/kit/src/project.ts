// Pure helpers for naming a project, shared by kit's resolver and the harness adapters.
import { isRepositoryKey } from "@loadsheet/schema/helpers";

/** `owner/repo` from a remote URL, or undefined for a local path or a URL with fewer than two segments. */
export const repoOfRemote = (url: string): string | undefined => {
  const trimmed = url.trim();
  let path: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const remote = new URL(trimmed);
      if (remote.protocol === "file:" || !remote.hostname) return undefined;
      path = remote.pathname;
    } catch {
      return undefined;
    }
  } else {
    const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.*)$/.exec(trimmed);
    if (!scp?.[2] || scp[2].startsWith("/")) return undefined;
    path = scp[2];
  }
  const segments = path
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "")
    .split("/")
    .filter(Boolean);
  if (segments.length < 2) return undefined;
  const key = segments.slice(-2).join("/");
  return isRepositoryKey(key) ? key.toLowerCase() : undefined;
};

/**
 * The project key of a session whose harness recorded its repository: `owner/repo@<folder key>`.
 * The resolver names it by the folder's current remote while the folder has one, so a session
 * recorded before the remote moved counts under the same project as one after; else by the
 * recorded repository. A folder that is `unknown` leaves the recorded repository alone.
 */
export const recordedProject = (repo: string, folder: string): string =>
  folder === "unknown" ? repo : `${repo}@${folder}`;

/** The repository and folder key of a `recordedProject` key, or undefined for any other key. */
export const splitRecordedProject = (key: string): { repo: string; folder: string } | undefined => {
  const at = key.indexOf("@");
  if (at === -1) return undefined;
  const repo = key.slice(0, at);
  const folder = key.slice(at + 1);
  return isRepositoryKey(repo) && /^[~/]/u.test(folder) ? { repo, folder } : undefined;
};
