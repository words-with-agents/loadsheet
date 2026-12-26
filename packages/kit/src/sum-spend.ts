// Spend runs: the six fields `SpendCell.runs` holds flat per run, and how runs join.
import { RUN_GAP_SECONDS } from "@loadsheet/schema";

/** Fields of a spend run, flat in `SpendCell.runs`. */
export const SPEND_FIELDS = 6;

/** One spend run, the fields `SpendCell.runs` holds flat. */
interface SpendRun {
  first: number;
  last: number;
  requests: number;
  tokens: number;
  context: number;
  since: number;
}

/**
 * Spend runs sorted and joined: runs of one turn (same `since`) at most `RUN_GAP_SECONDS` apart,
 * on one UTC day, become one, their requests, tokens and context summed. A run never crosses
 * midnight, so a range of days keeps or drops it whole, as it does the day's tokens.
 */
export const joinSpend = (...lists: readonly (readonly number[])[]): number[] => {
  if (lists.length === 1 && lists[0]!.length === SPEND_FIELDS) return lists[0]!.slice();
  const runs: SpendRun[] = [];
  for (const list of lists)
    for (let index = 0; index + SPEND_FIELDS - 1 < list.length; index += SPEND_FIELDS) {
      runs.push({
        first: list[index]!,
        last: list[index + 1]!,
        requests: list[index + 2]!,
        tokens: list[index + 3]!,
        context: list[index + 4]!,
        since: list[index + 5]!,
      });
    }
  runs.sort((a, b) => a.since - b.since || a.first - b.first || a.last - b.last);
  const joined: SpendRun[] = [];
  for (const run of runs) {
    const previous = joined.at(-1);
    if (
      previous &&
      previous.since === run.since &&
      run.first - previous.last <= RUN_GAP_SECONDS &&
      Math.floor(run.first / 86_400) === Math.floor(previous.first / 86_400)
    ) {
      previous.last = Math.max(previous.last, run.last);
      previous.requests += run.requests;
      previous.tokens += run.tokens;
      previous.context += run.context;
    } else joined.push(run);
  }
  const flat: number[] = [];
  for (const run of joined)
    flat.push(run.first, run.last, run.requests, run.tokens, run.context, run.since);
  return flat;
};
