// The host's thread each session of the walk belongs to, and the thread that opened it. The host
// runs a harness's session as a provider thread of one of its own threads: a thread holds several
// after a provider switch, and a delegated child is a thread of its own whose lineage names the
// thread that opened it, on whatever harness that one runs. `readMessages` hands out a session
// under its harness's own id, so two sessions of one host thread, or a parent and its child, look
// unrelated until a caller joins them here by `SessionMessages.thread`.
//
// The native ids are the ones the host's titles and pull requests are keyed by (the host's
// `lineage` query), with the Claude session a thread's runtime last resumed where no provider thread
// names it. An id leaves SQLite only to be hashed; a title is returned to the
// caller in memory, cut as a Scan cuts it, and goes nowhere else.
import { threadTitle, type Place, type StoreRow } from "@loadsheet/kit";
import { readDatabase } from "@loadsheet/kit/messages";
import { piSessionId } from "./pi-transcripts.ts";
import { hostAdapters, hostStores } from "./host-code.ts";
import { threadHashes } from "./store-facts.ts";

/**
 * The host's thread a session belongs to.
 *
 * @experimental
 */
export interface HostThread {
  /** The harness that ran the session, such as `claude-code`: `SessionMessages.harness`. */
  readonly harness: string;
  /** The host thread, as `threadHash` gives its id: the same for every session of the thread. */
  readonly thread: string;
  /** The host thread's title, cut as a Scan cuts one (`threadTitle`); absent when it has none. */
  readonly title?: string;
  /**
   * The host thread that opened this one, as `threadHash` gives its id: the `thread` of that
   * thread's own sessions, on whatever harness they ran. Absent when the host records none.
   */
  readonly opener?: string;
  /**
   * How it was opened, with `opener`: `subagent` a thread an agent delegated to, `fork` a copy of
   * the opener's conversation, `other` a relationship this version has no name for.
   */
  readonly relation?: "subagent" | "fork" | "other";
}

const text = (value: StoreRow[string] | undefined): string | undefined =>
  typeof value === "string" && value ? value : undefined;

/**
 * The host's thread of each session the host drove, keyed by the session's thread as the walk names it
 * (`SessionMessages.thread`, the `threadHash` of the harness's own session id). Sessions with the
 * same `thread` are one host thread's, and a session whose `opener` is another's `thread` was opened
 * by it, also when the two ran on different harnesses.
 *
 * It reads the host's database once, read-only, and writes nothing. No database gives an empty
 * map; one that is there and cannot be read throws an error that names its path. Call it before
 * or after a walk: it is not part of `readMessages`, and a session the host did not drive has no entry.
 *
 * @experimental The shape may change in any release while it is used by one program.
 */
export const hostThreads = async (place: Place): Promise<ReadonlyMap<string, HostThread>> => {
  const threads = new Map<string, HostThread>();
  const hash = threadHashes();
  for (const adapter of hostAdapters) {
    const { harnessOf, statePath, sessions } = hostStores(adapter);
    const providers = new Map<string, string | undefined>();
    const rows = await readDatabase(statePath(place), sessions.queries.lineage);
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      const provider = row.provider;
      if (typeof provider !== "string") continue;
      let harness = providers.get(provider);
      if (harness === undefined && !providers.has(provider)) {
        harness = harnessOf(provider);
        providers.set(provider, harness);
      }
      if (!harness) continue;
      const native = text(row.id);
      const id = native && harness === "pi" ? piSessionId(native) : native;
      const thread = text(row.thread);
      if (!id || !thread) continue;
      const title = threadTitle(row.title);
      const opener = text(row.opener);
      // A lineage older than the relationship names only the parent, which was a subagent's.
      const relation = row.relation ?? "subagent";
      const entry: {
        harness: string;
        thread: string;
        title?: string;
        opener?: string;
        relation?: "subagent" | "fork" | "other";
      } = {
        harness,
        thread: hash(thread),
      };
      if (title) entry.title = title;
      if (opener && opener !== thread) {
        entry.opener = hash(opener);
        entry.relation = relation === "subagent" || relation === "fork" ? relation : "other";
      }
      threads.set(hash(id), entry);
    }
  }
  return threads;
};
