import { NO_REPOSITORY, type UsageRow, type UsageTotals } from "@loadsheet/core";
import { orgOf, type Usage } from "@loadsheet/schema/report";
import { harnessName, projectOf } from "./report";
import { folds } from "./table";

/** Rows a list shows before the rest fold behind "Show more". */
const TOP = 5;

/**
  A row of the usage table: one org, a project or harness under a row, the fold, or every harness summed. The fold
  row stays below its list once the list is shown whole (`open`), to fold it again.
*/
export type UsageTableRow =
  | { t: "grp"; key: string; row: UsageRow; label: string; canOpen: boolean; open: boolean }
  | { t: "it"; key: string; row: UsageRow; label: string }
  | {
      t: "more";
      key: string;
      list: string;
      level: 0 | 1;
      n: number;
      tokens: number;
      open: boolean;
    };

const orgOfProject = (name: string) => (name === NO_REPOSITORY ? NO_REPOSITORY : orgOf(name));

/**
  The usage table from `usageTotals`: one row per org, opening onto its projects, then every harness summed, last,
  opening onto each harness when there are several. `order` sorts each list (orgs, an org's projects, harnesses);
  without it they keep `usageTotals`' order, by tokens. Each list shows its top five and folds the rest behind one
  row, which stays below the list once it opens. `open` holds the keys of open rows (`all`, `org:<name>`), `more` the lists shown whole (`orgs`, `all`,
  `org:<name>`).
*/
export function usageRows(
  totals: UsageTotals,
  open: ReadonlySet<string>,
  more: ReadonlySet<string>,
  order?: (a: UsageRow, b: UsageRow) => number,
): UsageTableRow[] {
  const out: UsageTableRow[] = [];
  const sorted = <T extends { row: UsageRow }>(items: T[]) =>
    order ? [...items].sort((a, b) => order(a.row, b.row)) : items;
  const fold = <T extends { row: UsageRow }>(
    list: string,
    level: 0 | 1,
    items: T[],
    each: (item: T) => void,
  ) => {
    if (!folds(items.length, TOP)) {
      items.forEach(each);
      return;
    }
    const open = more.has(list);
    for (const item of open ? items : items.slice(0, TOP)) each(item);
    const rest = items.slice(TOP);
    out.push({
      t: "more",
      key: `more:${list}`,
      list,
      level,
      n: rest.length,
      tokens: rest.reduce((n, item) => n + item.row.tokens, 0),
      open,
    });
  };
  const children = (key: string, items: { row: UsageRow; label: string }[]) =>
    fold(key, 1, sorted(items), ({ row, label }) =>
      out.push({ t: "it", key: `${key}:${row.name}`, row, label }),
    );

  const byOrg = Map.groupBy(totals.projects, (p) => orgOfProject(p.name));
  fold("orgs", 0, sorted(totals.orgs.map((row) => ({ row }))), ({ row: org }) => {
    const key = `org:${org.name}`;
    const projects = byOrg.get(org.name) ?? [];
    // A single project under the org's own name, "no repository", opens onto nothing new.
    const canOpen = !(projects.length === 1 && projects[0]?.name === org.name);
    const isOpen = canOpen && open.has(key);
    out.push({ t: "grp", key, row: org, label: org.name, canOpen, open: isOpen });
    if (isOpen)
      children(
        key,
        projects.map((row) => ({ row, label: row.name })),
      );
  });
  const harnesses = totals.harnesses.map((row) => ({ row, label: harnessName(row.name) }));
  const several = harnesses.length > 1;
  out.push({
    t: "grp",
    key: "all",
    row: totals.all,
    label: several ? "All harnesses" : (harnesses[0]?.label ?? "All harnesses"),
    canOpen: several,
    open: several && open.has("all"),
  });
  if (several && open.has("all")) children("all", harnesses);
  return out;
}

/** Days a row's sparkline covers, ending on the last day the usage counts. */
export const SPARK_DAYS = 30;

/**
  Each table row's tokens per day over the `days` up to the usage's last day, by the row keys `usageRows` gives
  (`all`, `org:<name>`, `org:<org>:<project>`, `all:<harness>`). Empty when the usage counts tokens on one day or none,
  since a line needs two.
*/
export function usageDaily(usage: Usage | undefined, days = SPARK_DAYS): Map<string, number[]> {
  const out = new Map<string, number[]>();
  const cells = usage?.tokens ?? [];
  const seen = new Set(cells.map((cell) => cell.day));
  if (seen.size < 2) return out;
  const last = [...seen].reduce((a, b) => (b > a ? b : a));
  const end = Date.parse(`${last}T00:00:00Z`);
  const index = new Map<string, number>();
  for (let i = 0; i < days; i++)
    index.set(new Date(end - (days - 1 - i) * 86_400_000).toISOString().slice(0, 10), i);
  const add = (key: string, at: number, tokens: number) => {
    let row = out.get(key);
    if (!row) out.set(key, (row = Array.from({ length: days }, () => 0)));
    row[at]! += tokens;
  };
  for (const cell of cells) {
    const at = index.get(cell.day);
    if (at === undefined) continue;
    const tokens =
      cell.input + cell.output + cell.cacheRead + cell.cacheWrite + (cell.unsplit ?? 0);
    const project = projectOf(cell.project);
    const org = orgOfProject(project);
    add("all", at, tokens);
    add(`all:${cell.harness}`, at, tokens);
    add(`org:${org}`, at, tokens);
    add(`org:${org}:${project}`, at, tokens);
  }
  return out;
}
