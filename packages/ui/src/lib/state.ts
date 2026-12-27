import type { Report } from "@loadsheet/schema";
import { type App, type InjectionKey, type ShallowRef, inject, shallowRef } from "vue";
import type { Pack, ShareForm } from "./report";

/**
  The report on screen and where it came from. The host app makes one with `createLoadsheet` and installs it, and the
  views read it with `useLoadsheet`, so nothing here is module state: each app, and each server render, has its own.
*/
export interface Loadsheet {
  report: ShallowRef<Report>;
  /** True while the report on screen is the bundled example. */
  isExample: ShallowRef<boolean>;
  /** True while the report on screen came from a shared link. */
  shared: ShallowRef<boolean>;
  /** Set when the URL carried a report this page couldn't read, so the page can say so instead of showing the example. */
  linkError: ShallowRef<string | undefined>;
  /** The packs the pack page can show without a server, by `owner/repo[/dir]`. */
  packs: Record<string, Pack>;
  /** The page a share link opens on, such as `https://loadsheet.dev/`. */
  shareBase: () => string;
  /** How a share link addresses that page. */
  shareForm: ShareForm;
  /** Reads a report.json the user dropped or picked. Throws a SchemaError with every issue's path. */
  openFile: (file: File) => Promise<void>;
  /** Opens the report a share code carries, or sets `linkError` when it can't be read. */
  openShareCode: (code: string) => Promise<void>;
  install: (app: App) => void;
}

const LOADSHEET: InjectionKey<Loadsheet> = Symbol("loadsheet");

const EMPTY_REPORT: Report = {
  schema: 1,
  tool: "loadsheet",
  generatedAt: "1970-01-01T00:00:00.000Z",
  mode: "local",
  machines: [],
  window: ["1970-01-01", "1970-01-01"],
  config: {
    window: 30,
    via: { include: [], exclude: [] },
    ignore: [],
    rules: {
      "invisible-skill": { enabled: true, minSessions: 5, bareShare: 0.5 },
      "dead-skill": { enabled: true, minSessions: 20, minDays: 14 },
      "manual-only": { enabled: true, minUserUses: 3 },
      "expensive-description": { enabled: true, maxChars: 300 },
      "dead-pack": { enabled: true, minSkills: 5 },
      duplicate: { enabled: true },
      "heavy-instructions": { enabled: true, maxChars: 12000 },
      "dated-prompt": { enabled: true, minPressure: 3 },
      "missing-reference": { enabled: true },
      "idle-mcp": { enabled: true, minSessions: 20 },
      "harness-mismatch": { enabled: true, minSessions: 1 },
      drift: { enabled: true },
      "short-history": { enabled: true, minDays: 30 },
      "cache-ttl": { enabled: true },
      "cache-off": { enabled: true },
      "heavy-memory": { enabled: true, maxLines: 30, maxChars: 4000 },
      "stale-memory": { enabled: true, minFiles: 1 },
      "heavy-skill": { enabled: true, maxChars: 6000, minLoads: 20 },
      "oversized-subagent": { enabled: true, maxContext: 100000, minRequests: 500 },
      "pull-waiting": { enabled: true, maxWakes: 8, minThreads: 10 },
      "unparsed-frontmatter": { enabled: true },
      "dead-override": { enabled: true },
    },
  },
  coverage: [],
  sheet: [],
  findings: [],
  skipped: [],
};

export interface LoadsheetOptions {
  /** The report to show; when omitted, starts empty or uses `example()` if provided. */
  report?: Report;
  /** Optional fallback example report when `report` is omitted (keeps `isExample` true). */
  example?: () => Report;
  /** Packs the pack page can show without a server, by `owner/repo[/dir]`. */
  packs?: Record<string, Pack>;
  shareBase: () => string;
  /** @default "hash" */
  shareForm?: ShareForm;
}

export function createLoadsheet(options: LoadsheetOptions): Loadsheet {
  const state: Loadsheet = {
    report: shallowRef(options.report ?? (options.example ? options.example() : EMPTY_REPORT)),
    isExample: shallowRef(!options.report),
    shared: shallowRef(false),
    linkError: shallowRef(),
    packs: options.packs ?? {},
    shareBase: options.shareBase,
    shareForm: options.shareForm ?? "hash",
    async openFile(file) {
      const { parseReportJson } = await import("./report");
      const text = await file.text();
      try {
        state.report.value = parseReportJson(text);
      } catch (error) {
        if (!(error instanceof Error) || error.name !== "SchemaError") throw error;
        const { parseReport } = await import("@loadsheet/schema/report");
        state.report.value = parseReport(JSON.parse(text));
      }
      state.isExample.value = false;
      state.shared.value = false;
      state.linkError.value = undefined;
    },
    async openShareCode(code) {
      try {
        const { fromShareCode } = await import("./share");
        state.report.value = await fromShareCode(code);
        state.isExample.value = false;
        state.shared.value = true;
      } catch (e) {
        state.linkError.value = e instanceof Error ? e.message : String(e);
      }
    },
    install: (app) => void app.provide(LOADSHEET, state),
  };
  return state;
}

export function useLoadsheet(): Loadsheet {
  const state = inject(LOADSHEET);
  if (!state) throw new Error("loadsheet's views need createLoadsheet() installed in the app");
  return state;
}
