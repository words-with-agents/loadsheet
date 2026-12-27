import { defineQuery, type QueryRow } from "./query.ts";

/** The most of a MEMORY.md index Claude Code loads at the start of a session. */
const LOADED_LINES = 200;
const LOADED_BYTES = 25 * 1024;

export const memoryWeight = defineQuery({
  id: "memory-weight",
  title: "Memory weight",
  why: "How much each project's auto memory weighs on disk: the files in its memory folder, and the lines and bytes of its MEMORY.md index.",
  when: "Before trimming memory, to find the index that grew into a notebook and the folder that kept dated state.",
  related: ["first-turn-context"],
  run: (tables) => {
    const indexes = [];
    for (let i = 0; i < tables.items.length; i++) {
      const item = tables.items[i]!;
      if (item.kind === "memory" && item.memoryBytes !== null) indexes.push(item);
    }
    if (indexes.length > 1) {
      indexes.sort(
        (a, b) =>
          (b.memoryBytes ?? 0) - (a.memoryBytes ?? 0) ||
          (a.harness < b.harness ? -1 : +(a.harness > b.harness)) ||
          (a.name < b.name ? -1 : +(a.name > b.name)),
      );
    }
    const rows: QueryRow[] = [];
    let totalFiles = 0;
    let totalLines = 0;
    let totalBytes = 0;
    let totalStale = 0;
    let whole = 0;
    let unmeasured = 0;
    for (let i = 0; i < indexes.length; i++) {
      const item = indexes[i]!;
      rows.push({
        project: item.name,
        files: item.memoryFiles,
        lines: item.memoryLines,
        bytes: item.memoryBytes,
        stale: item.memoryStale,
      });
      totalFiles += item.memoryFiles ?? 0;
      totalBytes += item.memoryBytes!;
      totalStale += item.memoryStale ?? 0;
      if (item.memoryLines === null) {
        unmeasured += 1;
      } else {
        totalLines += item.memoryLines;
        if (item.memoryLines <= LOADED_LINES && item.memoryBytes! <= LOADED_BYTES) whole += 1;
      }
    }
    return {
      sections: [
        {
          title: "Memory indexes",
          columns: [
            { key: "project", label: "project" },
            { key: "files", label: "files", format: "count" as const },
            { key: "lines", label: "lines", format: "count" as const },
            { key: "bytes", label: "bytes", format: "count" as const },
            { key: "stale", label: "stale", format: "count" as const },
          ],
          rows,
        },
        {
          title: "Total",
          columns: [
            { key: "indexes", label: "indexes" },
            { key: "files", label: "files", format: "count" as const },
            { key: "lines", label: "lines", format: "count" as const },
            { key: "bytes", label: "bytes", format: "count" as const },
            { key: "stale", label: "stale", format: "count" as const },
          ],
          rows: [
            {
              indexes: `${indexes.length} ${indexes.length === 1 ? "index" : "indexes"}`,
              files: totalFiles,
              lines: totalLines,
              bytes: totalBytes,
              stale: totalStale,
            },
          ],
        },
      ],
      coverage: [
        {
          join: `on-disk indexes within the full-load limits (${LOADED_LINES} lines, 25KB)`,
          matched: whole,
          total: indexes.length,
          unit: "indexes",
        },
      ],
      notes: [
        "Worktrees and subdirectories of a repository share one index by default. ~ redacts a home prefix; ~unknown labels copied or unknown homes, which are inventory only.",
        "files: every file in the memory folder, MEMORY.md among them, archive/ left out; a folder with no MEMORY.md loads nothing and has no row.",
        ...(unmeasured
          ? [
              `Line counts were not measured for ${unmeasured} oversized ${unmeasured === 1 ? "index" : "indexes"}; the line total counts only measured indexes.`,
            ]
          : []),
        "stale: non-durable notes that name a pull request, branch or date and are unchanged for 30 days, judged where they were read; no memory's text is kept.",
        "Rows are indexes on disk, not confirmed session loads. User settings, the environment, and settings for the current project can exclude disabled or relocated default indexes; other projects' settings are not checked.",
        "Memory is as it is now: the window and --split-at do not apply.",
      ],
    };
  },
});
