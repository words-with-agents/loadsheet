// What the Claude Code and Codex transcript readers count alike: a prompt's tone, a request's
// active time and its place on the timeline, and the bytes their JSON scanners look for.
import { activeGap, promptPolite, promptSwears, promptTone } from "@loadsheet/kit";
import type { Thread } from "@loadsheet/schema";

/**
 * A prompt's tone, and its turn's tone counters: one for each flag the tone raised, and the swear
 * and polite entries it matched.
 */
export const toneOfPrompt = (text: string) => {
  const tone = promptTone(text);
  const swears = tone.swore ? promptSwears(text) : [];
  const polite = tone.thanked ? promptPolite(text) : [];
  return {
    tone,
    counts: {
      ...(tone.yelled ? { yelled: 1 } : {}),
      ...(tone.shouted ? { shouted: 1 } : {}),
      ...(tone.swore ? { swore: 1 } : {}),
      ...(tone.thanked ? { thanked: 1 } : {}),
      ...(swears.length ? { swears } : {}),
      ...(polite.length ? { polite } : {}),
    },
  };
};

/**
 * The seconds of work between the conversation's latest request and one at `time`, in epoch ms,
 * and the latest request moved to it. A line written out of order adds no time and leaves the
 * latest request where it was.
 */
export const activeSince = (state: { at?: number }, time: number): number => {
  const seconds = activeGap(state.at, time);
  if (state.at === undefined || time > state.at) state.at = time;
  return seconds;
};

/**
 * A request's place on the timeline, in whole seconds since the epoch. None for a request with no
 * time, or for a subagent's that does not say which it is, which would draw as its parent.
 */
export const timelineAt = (time: number, thread: Thread, agent: string | undefined) =>
  Number.isNaN(time) || (thread === "subagent" && agent === undefined)
    ? {}
    : { at: Math.floor(time / 1000) };

export const QUOTE = 0x22;
export const COMMA = 0x2c;
export const COLON = 0x3a;
export const BACKSLASH = 0x5c;
export const OPEN = 0x7b;
export const CLOSE = 0x7d;
export const BRACKET = 0x5b;
export const isSpace = (code: number | undefined) =>
  code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09;
