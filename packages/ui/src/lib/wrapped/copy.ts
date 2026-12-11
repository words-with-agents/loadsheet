// Wrapped's words, as approved in the v5 prototype. {name} is filled from the data; \n is a line break.
// The layout fits up to: HEAD 2 lines x 14 characters, SIDE 80, BODY 110, NOTE 60.
// {n|one|many} picks the word for the count in {n}: "{n} {n|time|times}" reads "1 time" and "3 times".
/** @internal */
export const COPY = {
  title: "loadsheet Wrapped — your last {days} days",
  titleOne: "loadsheet Wrapped — one day",
  mark: "loadsheet Wrapped",
  by: "by Words With Agents",
  byHref: "https://github.com/words-with-agents",
  dayCount: "{n} {unit}",
  day: "day",
  days: "days",
  more: "{n} more",
  slides: {
    // head and hint can use {days}, {harnesses}, {from} and {to}
    welcome: {
      head: "How your last\n{days} days went",
      headOne: "How your\nday went",
      hint: "Arrow keys, scroll, or click",
      // the story's one privacy line
      local: "Counted on this machine. Nothing was uploaded.",
      // under the row of harness dots; {n} is how many harnesses have chats in the window
      stat: "{n} {n|harness|harnesses}",
    },
    days: {
      // when Claude Code's history is long enough that its 30-day cleanup is what cut it off
      head: "days still\non disk",
      body: "{from} to {to}. Claude Code deletes chats after 30 days by default.",
      // a shorter history: nothing was deleted yet, so it reads as how far back the chats go
      headNew: "{days|day|days} of chats\nso far",
      bodyNew: "Your oldest chat on this machine is from {from}.",
      bodyOne: "Your chats on this machine are all from {to}.",
      // `--days` cut the history at the window's first day, so older chats may exist
      headFull: "{days|day|days} of chats",
      bodyFull: "{from} to {to}.",
      bodyFullOne: "On {to}.",
    },
    tokens: {
      head: "tokens",
      body: "About {novels} {novels|novel|novels} at 100k tokens each.",
      bodySmall: "Less than a novel at 100k tokens.",
      started: "You started {sessions} {sessions|chat|chats}.",
      startedAgents:
        "You started {sessions} {sessions|chat|chats}, and your agents started {subagents} more on their own.",
    },
    dollars: {
      head: "at public\nAPI prices",
      body: "This is what your tokens would cost at {date} rates, not a bill.",
      partial:
        "Estimate for {priced} of your tokens at {date} rates. The rest have no known price.",
      cache:
        "{cache} of your input was reused from the prompt cache, which costs less at API rates.",
    },
    limits: {
      head: "per 1% of your\n{harness} limit",
      // Codex can reset a limit early, so the windows are counted, not calendar weeks
      body: "A full week is {full} at API prices. You filled {maxed} of {weeks} weekly {weeks|limit|limits}.",
      bodyNever:
        "A full week is {full} at API prices. You never filled one of your {weeks} weekly {weeks|limit|limits}.",
      claude: "Claude Code answered with its usage-limit message {n} {n|time|times}.",
      full: "100%",
    },
    busiest: {
      side: "tokens on {weekday} {date}, your busiest day.",
      // the popover on a hovered or focused day bar
      pop: {
        date: "{weekday} {date}",
        tokens: "tokens",
        sessions: "your chats",
        subagents: "agents' chats",
        requests: "requests",
      },
    },
    together: {
      side: "agents working at once in the busiest hour of a typical day.",
      body: "Agents started by your agents count too. Your record: {peak} at once, on {weekday} {date} at {time}.",
    },
    rhythm: {
      head: "{n|hour|hours} of the day\nyour agents ran",
      lines: [
        "{hour} is your peak hour",
        // the weekday, not a date: the busiest-day slide already names one date
        "{share} on {weekday}s, your busiest day of the week",
        "{weekend} on weekends",
        "{night} from midnight to 6:00",
      ],
      total: "{agentTime} of agent work in {days} {days|day|days}, counting every agent's time.",
      span: {
        year: "year",
        years: "years",
        month: "month",
        months: "months",
        day: "day",
        days: "days",
        hour: "hour",
        hours: "hours",
      },
      weekdays: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
      weekdayNames: ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"],
      hour: "{from}:00",
    },
    turns: {
      head: "of agent work\nper turn",
      body: "A turn is one prompt of yours and everything the agent did for it, often several model requests and tool calls. That's the median of {turns} turns; one in ten kept the agent busy past {p90}.",
      median: "median {v}",
    },
    projects: {
      head: "{n|project|projects}\ntouched",
      body: "Your top project, {top}, used {topShare} of your tokens.",
      bodyOne: "All your tokens went to {top}.",
      bodyNoRepo: "{topShare} of your tokens went to chats outside a repository.",
      bodyOneNoRepo: "All your tokens went to chats outside a repository.",
      // the popover on a hovered or focused cell
      pop: { tokens: "tokens", sessions: "chats", compactions: "compactions" },
    },
    models: {
      side: "of your tokens went to {model}. {second} came second with {secondShare}.",
      sideOne: "of your tokens went to {model}, the only model you used.",
    },
    tone: {
      head: "of your chats\nhad you yelling",
      body: "You yelled in {yelled} of {prompts} prompts, including {shouted} in all caps and {swore} with a swear word or insult.",
      bodyShouted: "You yelled in {yelled} of {prompts} prompts, including {shouted} in all caps.",
      bodySwore:
        "You yelled in {yelled} of {prompts} prompts, including {swore} with a swear word or insult.",
      bodyPlain: "You yelled in {yelled} of {prompts} prompts.",
      harness: "You were hardest on {harness}: {yelled} of its {sessions} chats.",
      harnessOnly: "{harness} heard it in {yelled} of the {sessions} chats you typed in.",
      calm: "{harness} got off easiest, {yelled} of {sessions}.",
      calmNever: "You never yelled at {harness}, not once in {sessions} chats.",
      same: "Every harness heard you yell about as often.",
      sameNever: "None of these harnesses heard you yell.",
    },
    toneWords: {
      head: "How you talk\nto machines",
      // under the big counts: the swears, then the polite words, each summed over the words of loadsheet's list
      darkLabel: "{n|swear|swears}",
      lightLabel: "{n|polite word|polite words}",
      compare:
        "You were polite in {politePrompts} of {prompts} prompts and swore in {swearPrompts}.",
      compareNoSwears:
        "You were polite in {politePrompts} of {prompts} prompts and never swore once.",
      compareNoPolite:
        "You swore in {swearPrompts} of {prompts} prompts and never said please or thanks.",
      noSwears: "Not one swear",
      noPolite: "Not one please",
      privacy: "Counted per word on loadsheet's list. Prompts are never kept.",
    },
    compactions: {
      head: "{n|time|times} a chat\ncompacted",
      body: "Compacting swaps a chat’s history for a summary. It happened in {compacted} of your {sessions} chats.",
      bodyAll:
        "Compacting swaps a chat’s history for a summary. It happened in every chat you started.",
    },
    quadrant: {
      head: "{n|skill|skills} you\ndon’t use",
      headAll: "{n|skill, and\nyou use it|skills, all\nof them used}",
      body: "Out of {installed} in {harness}. Listed in full, their descriptions take about {tokens} tokens before you type.",
      bodyAll:
        "Listed in full in a {harness} chat, their descriptions take about {tokens} tokens before you type.",
      used: "{n} used",
      never: "{n} unused in {days} {days|day|days}",
      mostUsed: "most used",
      heaviest: "heaviest unused",
      perChat: "{n} tokens",
      pop: {
        uses: "uses",
        none: "none in {days} {days|day|days}",
        lastUsed: "last used",
        perChat: "tokens per chat",
      },
    },
    doctor: {
      side: "tokens you can free up in every {harness} chat.",
      body: "Your agent re-reads them at every step: {tokens} tokens in {days} {days|day|days}.",
      starts: "loaded before you type {n}",
      fixes: "you can cut {n}",
      free: "left for your work {n}",
      share: "Share your Wrapped",
      fix: "Copy prompt to fix your setup",
      copied: "Prompt copied. Paste it into {harness}.",
      copyFailed: "Couldn’t copy. Run npx loadsheet in {harness}.",
      // the prompt the fix button copies, in the local dashboard's format
      prompt:
        "Apply these loadsheet fixes to my {harness} setup. Run `npx loadsheet --json` to get the exact edits.",
      saves: " (saves {n} tokens per chat)",
      hide: "Hide {n} skills listed for weeks and never used",
      shorten: "Shorten {n} long descriptions",
      hideManual: "Hide {n} manual-only skills from the model",
      fitList: "Fit {n} skills cut from the list",
      keepYear: "Keep chats for a year",
    },
  },
  share: {
    title: "Share your Wrapped",
    close: "Close",
    steps: { pick: "Pick a card", copy: "Copy the image", post: "Post it" },
    itemsLabel: "What’s on it",
    templates: {
      overview: { name: "Overview" },
      setup: { name: "Setup" },
      rhythm: { name: "Rhythm" },
    },
    items: {
      days: "Days",
      usd: "API price",
      model: "Top model",
      back: "Tokens back per chat",
      favorite: "Favorite skill",
      hours: "Hours a day",
      agentTime: "Agent time",
    },
    copy: "Copy image",
    copiedButton: "Copied",
    download: "Download",
    networks: { x: "X", linkedin: "LinkedIn", bluesky: "Bluesky" },
    copied: "Image copied. Paste it into your post.",
    copyFailed: "Couldn’t copy, so it downloaded. Attach it to your post.",
    downloaded: "Image downloaded",
    post: "My coding agents, wrapped. It runs locally and nothing is uploaded. See yours: {cmd}",
    card: {
      brand: "loadsheet",
      brand2: "wrapped",
      tokens: "tokens",
      inDays: "in {days} {days|day|days}",
      usd: "at API prices",
      modelShare: "{share} of tokens",
      unused: "{n|skill|skills} you don’t use",
      unused2: "in {harness}",
      back: "tokens back in every",
      back2: "{harness} chat",
      favorite: "Favorite skill",
      favoriteUses: "{uses} {uses|use|uses}",
      hours: "{n|hour|hours} of the day",
      hours2: "your agents ran",
      agentTime: "of agent work, added up",
      weekdays: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
    },
  },
};

export type WrappedCopy = typeof COPY;
/** The share dialog's words. */
export type ShareCopy = WrappedCopy["share"];

/** Fills `{name}` slots from `v`; a slot with no value stays as written. */
export const fill = (tpl: string, v: Record<string, unknown>): string =>
  tpl
    .replace(/\{(\w+)\|([^|{}]*)\|([^|{}]*)\}/g, (m, k: string, one: string, many: string) =>
      k in v ? (Number(String(v[k]).replace(/,/g, "")) === 1 ? one : many) : m,
    )
    .replace(/\{(\w+)\}/g, (m, k: string) => (k in v ? String(v[k]) : m));

type Tree = Record<string, unknown>;
const isTree = (v: unknown): v is Tree => !!v && typeof v === "object" && !Array.isArray(v);

/** Lays `b`'s leaves over `a`, going deeper where both sides are objects; a list or a string replaces whole. */
function merge(a: Tree, b: Tree) {
  for (const [k, v] of Object.entries(b)) {
    const here = a[k];
    if (isTree(v)) merge(isTree(here) ? here : (a[k] = {}), v);
    else a[k] = v;
  }
}

/** COPY with `override`'s strings in place of its own, as the layout checks swap in the longest the slots allow. */
export const mergeCopy = (override: unknown): WrappedCopy => {
  const out = structuredClone(COPY);
  if (isTree(override)) merge(out, override);
  return out;
};
