import {
  defineHarness,
  type FolderStore,
  type Harness,
  type SessionDriver,
  type SqliteSessionDriver,
} from "../../src/index.ts";
import type { MachineStore } from "../../src/node/index.ts";

/** A store over `<home>/.fold/<id>/meta.json`, whose `day` it counts a session on. */
const folder = (name: string, root: string): FolderStore => ({
  kind: "folder",
  name,
  root: (at) => `${at.home}/${root}`,
  depth: 1,
  files: ["meta.json"],
  facts: ({ files }) => {
    const { day } = JSON.parse(files["meta.json"] ?? "{}") as { day: string };
    return [{ type: "usage-session", day, via: "cli", project: "~/code", thread: "main" }];
  },
});

export const storedHarness: Harness = defineHarness({
  id: "stored",
  signals: {
    listing: "none",
    modelUse: "none",
    userUse: "none",
    instructions: "none",
    mcp: "none",
    tokens: "none",
    usage: "exact",
    cacheTtl: "none",
    turns: "none",
    hours: "none",
    tools: "none",
    limits: "none",
  },
  inventory: async () => [],
  machine: {
    home: (at) => `${at.home}/.fold`,
    sources: () => [],
    inventory: async () => [],
    stores: () => [folder("fold-sessions", ".fold")],
  },
});

/** A store no harness owns, as `scanMachine`'s `stores` option names it. */
export const driverStore: MachineStore = {
  ...folder("driver-sessions", ".driver"),
  harness: "driver",
};

/** A driver whose record `<home>/.drive/<folder>/<id>.json` names a session of `stored` no store has. */
export const jsonDriver: SessionDriver = {
  name: "drive-records",
  harness: "stored",
  root: (at) => `${at.home}/.drive`,
  depth: 1,
  read: (text) => {
    const { id, day } = JSON.parse(text) as { id: string; day: string };
    return {
      harness: "stored",
      ids: [id],
      via: "driver",
      fallback: "missing-transcript",
      facts: [{ type: "usage-session", day, via: "driver", project: "~/code", thread: "main" }],
    };
  },
};

/** A SQLite driver at `<home>/.drive.sqlite` whose `sessions` table names sessions of `stored`. */
export const sqliteDriver: SqliteSessionDriver = {
  kind: "sqlite",
  name: "sqlite-drive",
  harness: "stored",
  path: (at) => `${at.home}/.drive.sqlite`,
  query: "SELECT id, day FROM sessions WHERE day >= substr($since, 1, 10)",
  readRows: (rows) =>
    rows.map((row) => ({
      harness: "stored",
      ids: [String(row.id)],
      via: "driver",
      fallback: "missing-transcript",
      facts: [
        {
          type: "usage-session",
          day: String(row.day),
          via: "driver",
          project: "~/code",
          thread: "main",
        },
      ],
    })),
};
