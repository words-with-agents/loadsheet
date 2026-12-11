import type { Day } from "@loadsheet/schema";

// The shape of the data loadsheet Wrapped tells its story from.

/** A model's list prices in USD per million tokens. */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  /** The page the prices come from. */
  source: string;
  /** What the price leaves out, such as a long-context tier. */
  note?: string;
}

/** A price table and when it was read. */
export interface PriceTable {
  /** The day the prices were read from their sources. */
  fetched: Day;
  unit: "USD per MTok";
  sources: string[];
  /** Prices by model id, as the harnesses name the models. */
  models: Record<string, ModelPrice>;
}

/** Token counters summed over cells. `tokens` is input + output + cache read + cache write + unsplit. */
export interface WrappedTokens {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  unsplit: number;
  requests: number;
  tokens: number;
}

export interface WrappedWindow {
  /** The Report's window. */
  report: [Day, Day];
  /** The days each harness has usage on, in order. */
  perHarness: Record<string, Day[]>;
  firstDay: Day;
  lastDay: Day;
  /** Days from firstDay to lastDay, both counted. */
  days: number;
  /** Days with any usage. */
  activeDays: number;
  /** The window the Report was asked for, in days. */
  requestedDays: number;
  /** Days of usage kept when `--days` cut usage history to them; absent when it keeps every day, so firstDay is the oldest chat. */
  usageDays?: number;
}

export interface WrappedModel {
  model: string;
  harnesses: string[];
  tokens: number;
  share: number;
  requests: number;
  split: Pick<
    WrappedTokens,
    "input" | "output" | "cacheRead" | "cacheWrite" | "cacheWrite5m" | "cacheWrite1h"
  >;
  priced: boolean;
  /** Absent when the model has no price. */
  usd?: number;
}

export interface WrappedHarness {
  harness: string;
  tokens: number;
  share: number;
  /** Main conversations. */
  sessions: number;
  subagentSessions: number;
  compactions: number;
  /** Its priced models' tokens at list prices. */
  usd: number;
}

export interface WrappedDay {
  day: Day;
  tokens: number;
  /** Main conversations started that day. */
  sessions: number;
  subagentSessions: number;
  requests: number;
}

export interface WrappedProject {
  /** `owner/repo`, or `no repository` for every folder that is none. */
  project: string;
  /** Whether the repository is public, when `WrappedOptions.isPublic` says. */
  public?: boolean;
  tokens: number;
  share: number;
  /** Main conversations. */
  sessions: number;
  compactions: number;
}

export interface WrappedSkill {
  name: string;
  harness: string;
  pack?: string;
  installed: boolean;
  managedBy?: string;
  tokens: number;
  tokensBasis: "measured" | "estimated";
  uses: number;
  byModel: number;
  byUser: number;
  lastUsed?: Day;
  sessionsExposed: number;
  exposureShare: number;
}

/** Items and the tokens a chat would save, with that as a share of 200k tokens. */
export interface WrappedSaving {
  items: number;
  tokensPerChat: number;
  pct200k: number;
}

export interface WrappedDoctorHarness {
  harness: string;
  /** Tokens a chat starts with now; absent when no session reported it. */
  startsWith?: number;
  contextWindow: number;
  startsWithPct200k?: number;
  /** One row per rule with a fix, the most tokens first. A skill can be in two rows. */
  breakdown: { rule: string; items: number; tokens: number }[];
  /** Findings with a fix, each item counted once. */
  applyFixes: WrappedSaving & { pctOwnWindow: number };
  /** Findings with no fix: the person's call. */
  needsYourOk: WrappedSaving;
  all: WrappedSaving;
  mainSessions: number;
  mainRequests: number;
  /** Its cache-read price, weighted by cache-read tokens over its priced models. */
  cacheReadUsdPerMTok: number;
  /** The savings at that price: once per main session, or once per main request. */
  usd: { applyFixes: number; all: number; applyFixesPerRequest: number; allPerRequest: number };
}

/** A finding about a harness's settings, with the values its fixes set. */
interface WrappedSettingsFix {
  rule: string;
  harness: string;
  evidence: Record<string, number>;
  set: ({ key: string; value: string | number | boolean } | undefined)[];
}

export interface WrappedDoctor {
  perHarness: WrappedDoctorHarness[];
  total: WrappedDoctorHarness["usd"];
  settingsFixes: WrappedSettingsFix[];
}

/** The context a harness's chats would get back from its fixes. */
interface WrappedContextBack {
  tokensPerChat: number;
  pct200k: number;
  items: number;
  removeUnused: { items: number; tokens: number };
  trimDescriptions: { items: number; tokens: number };
  withYourOk: { tokensPerChat: number; pct200k: number };
  contextWindow: number;
  startsWith?: number;
  mainRequests: number;
  perRequestTokens: number;
  perRequestUsd: number;
  withYourOkPerRequestTokens: number;
  withYourOkPerRequestUsd: number;
}

/** A harness's skill figures; never summed across harnesses. */
export interface WrappedDerivedHarness {
  /** Skills installed in the harness. */
  installed: number;
  /** Of those, the ones never used in it. */
  neverUsed: { count: number; tokensPerChat: number };
  /** The median tokens per chat among its installed skills; heavy is strictly above. */
  heavyThreshold: number;
  heavyUnused: {
    count: number;
    tokensPerChat: number;
    top: { name: string; tokens: number }[];
  };
  topUsedSkills: { name: string; uses: number; tokens: number }[];
  /** Whether the harness records skill calls; without it, zero uses means unmeasured, not unused. */
  usesMeasured: boolean;
  contextBack: WrappedContextBack;
}

export interface WrappedDerived {
  /** The harness with the most tokens among those with a sheet. */
  headlineHarness?: string;
  perHarness: Record<string, WrappedDerivedHarness>;
}

export interface WrappedRhythm {
  /** Requests per local weekday, Monday first, and local hour. */
  requests: number[][];
  /** Local hours with any request, per local day. */
  activeHoursPerDay: Record<Day, number>;
}

/** Time at work: gaps of at most 300 seconds between a conversation's requests, added up. */
export interface WrappedAgentTime {
  hours: number;
  mainHours: number;
  subHours: number;
  /** `hours` in days of 24 hours. */
  days: number;
}

/**
 * Conversations working at once, subagents included, averaged over an hour: an hour's seconds of
 * work divided by 3,600. A conversation works from a request until the next one at most 300 s later.
 */
export interface WrappedTogether {
  /** The mean of each day's busiest hour. */
  avgPeak: number;
  /** The busiest hour of all. */
  peak: number;
  /** When `peak` began, as a local ISO time to the minute. */
  peakAt: string;
  /** The UTC day `peak` fell on, the `perDay` bar it belongs to; `perDay` rounds, so its maximum can tie. */
  peakDay: Day;
  /** Each UTC day's busiest hour, for days with any work. */
  perDay: Record<Day, number>;
}

/** How long a turn took, from your message to the agent's last step before your next one. */
export interface WrappedTurnLengths {
  count: number;
  /** Read off the buckets, so as close as a bucket's edges. */
  medianSeconds: number;
  p90Seconds: number;
  /** Turns per length, shortest first, one bucket per `TURN_LENGTH_SECONDS` edge. */
  buckets: { label: string; n: number }[];
}

/** What a plan's weekly limit held, at API prices. Only Codex reports how full its limit is. */
export interface WrappedLimits {
  harness: string;
  /** Weeks whose peak is known: a week a reset day leaves unsure is left out of every field. */
  weeks: number;
  /** Of those weeks, the ones that reached 100%. */
  maxedWeeks: number;
  usdPer1Pct: number;
  usdFullWeek: number;
  /** Times Claude Code answered with its usage-limit message. */
  claudeReached: number;
  /** Each week's fullest point and what it held. */
  perWeek: { resetsAt: number; peakPct: number; usd: number }[];
}

/**
 * Prompts and sessions in one harness, and how many of them had a yell. Only prompts you wrote
 * count: a brief an agent wrote to a delegated one is not yours.
 */
export interface WrappedToneCount {
  /** Prompts you wrote on a main conversation. */
  prompts: number;
  yelled: number;
  /** Main conversations with at least one prompt you wrote. */
  sessions: number;
  /** Main conversations with at least one prompt where you yelled. */
  sessionsYelled: number;
}

/**
 * Your prompts' tone in the harnesses that read it (Claude Code and Codex), counted on your
 * machine; no prompt text is kept. A prompt yelled when it is in capitals, swears or insults, or
 * says you are fed up ("bro", "wtf", "otra vez?!").
 */
export interface WrappedTone extends WrappedToneCount {
  /** Prompts mostly in capitals. */
  shouted: number;
  /** Prompts with a swear word or an insult, in English or Spanish. */
  swore: number;
  /** Prompts with please or thanks. */
  thanked: number;
  /**
   * For each swear-lexicon entry (`SWEAR_WORDS`) your prompts matched, how many of them did, each
   * prompt once per entry. Keyed by the entry, never by the words as typed: "fucking" counts under
   * "fuck". Absent when none matched.
   */
  swears?: Record<string, number>;
  /**
   * For each polite-word entry (`POLITE_WORDS`) your prompts matched, how many of them did, each
   * prompt once per entry. Keyed by the entry: "thx" counts under "thanks". Absent when none matched.
   */
  polite?: Record<string, number>;
  /** Per harness with enough prompts and sessions to give a rate. */
  perHarness: Record<string, WrappedToneCount>;
}

/** A day's top two harnesses and models by tokens, as `[id, tokens]`. */
export interface WrappedDayMix {
  h: [string, number][];
  m: [string, number][];
}

export interface WrappedData {
  schema: "loadsheet-wrapped/1";
  generatedAt: string;
  tool: string;
  window: WrappedWindow;
  totals: WrappedTokens & {
    sessions: { main: number; subagent: number; all: number };
    compactions: number;
    manualCompactions: number;
    /** Main conversations that compacted at least once. */
    sessionsCompacted: number;
  };
  dollars: {
    usd: number;
    pricedTokens: number;
    unpricedTokens: number;
    /** Models with no price, left out of `usd`. */
    unpricedModels: string[];
    prices: PriceTable;
    caveats: string[];
  };
  perDay: WrappedDay[];
  busiestDay: { byTokens: WrappedDay; bySessions: WrappedDay };
  dayMix: Record<Day, WrappedDayMix>;
  /** The 36 projects with the most tokens. */
  projects: WrappedProject[];
  /** Projects with any tokens, every folder that is no repository counted as one. */
  projectCount: number;
  models: WrappedModel[];
  harnesses: WrappedHarness[];
  skills: WrappedSkill[];
  doctor: WrappedDoctor;
  derived: WrappedDerived;
  /** Absent when no request has a known time. */
  rhythm?: WrappedRhythm;
  /** Absent when no request has a known gap. */
  agentTime?: WrappedAgentTime;
  /** Each of the four below is absent when there is too little data for it to say anything. */
  together?: WrappedTogether;
  turnLengths?: WrappedTurnLengths;
  limits?: WrappedLimits;
  tone?: WrappedTone;
  /** SVG logos by provider or harness key, painted in currentColor; the page fills them in. */
  icons?: Record<string, string>;
  /** Favicons by project, as data URIs; the page fills them in. */
  favicons?: Record<string, string>;
}

export interface WrappedOptions {
  /** The time zone the rhythm is in, as an IANA name; the runtime's own by default. */
  timeZone?: string;
  /** Prices to use instead of `PRICES`. */
  prices?: PriceTable;
  /** Whether a repository is public; projects get no `public` flag without it. */
  isPublic?: (project: string) => boolean | undefined;
  icons?: Record<string, string>;
  favicons?: Record<string, string>;
}
