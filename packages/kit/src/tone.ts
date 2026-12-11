// How a prompt reads, in four flags and the swear and polite words it matched, and who wrote it. The
// text is read where the prompt is parsed, and never kept.
import { POLITE_WORDS, SWEAR_WORDS } from "@loadsheet/schema";

/** What a prompt's tone says; `yelled` is true whenever `shouted` or `swore` is, or the prompt is plainly fed up. */
export interface PromptTone {
  readonly yelled: boolean;
  readonly shouted: boolean;
  readonly swore: boolean;
  readonly thanked: boolean;
}

// Swear words and insults in English and Spanish, one pattern per entry of `SWEAR_WORDS`, its
// variants folded into it. Each one is an obvious sign the user is angry; words with a technical
// sense ("dumb component", "garbage collection", "useless re-render") count only aimed at the agent.
const AT_YOU = String.raw`you(?:'re| are|r)? (?:so |such an? |fucking |really |completely |totally )?`;
const AT_IT = String.raw`(?:this|that|it)(?:'s| is) (?:so |fucking |total |complete |absolute )?`;
const SWEAR_PATTERNS: Readonly<Record<(typeof SWEAR_WORDS)[number], string>> = {
  fuck: String.raw`fuck\w*|f+u+c+k+\w*|fck\w*`,
  wtf: "wtf+",
  wth: "wth",
  stfu: "stfu",
  ffs: "ffs",
  omfg: "omfg",
  fml: "fml",
  shit: String.raw`shit\w*`,
  bullshit: "bullshit",
  crap: "crap(?:py)?",
  damn: "damn",
  dammit: "damnit|dammit",
  goddamn: String.raw`goddamn\w*`,
  // "you're so stupid", "such an idiot" and "a moron" count here, not as an entry aimed at you.
  stupid: "stupid",
  // "idiota" too.
  idiot: String.raw`idiot\w*`,
  moron: String.raw`moron\w*`,
  dumbass: "dumbass",
  asshole: "asshole",
  bitch: String.raw`bitch\w*`,
  pissed: "pissed",
  "jesus christ": "jesus christ",
  "you're useless": `${AT_YOU}useless`,
  "you're dumb": `${AT_YOU}dumb`,
  "you're incompetent": `${AT_YOU}incompetent`,
  "you're worthless": `${AT_YOU}worthless`,
  pathetic: `${AT_YOU}pathetic|${AT_IT}pathetic`,
  "this is garbage": `${AT_YOU}(?:garbage|trash)|${AT_IT}(?:garbage|trash)`,
  mierda: String.raw`mierda\w*`,
  joder: "joder|jodas",
  jódete: "j[oó]dete",
  jodido: "jodid[oa]s?",
  coño: "coño",
  puta: "put[oa]s?",
  hostia: "hostias?",
  cabrón: String.raw`cabr[oó]n\w*`,
  gilipollas: "gilipollas",
  imbécil: String.raw`imb[ée]cil\w*`,
  estúpido: "est[úu]pid[oa]s?",
  pendejo: "pendej[oa]s?",
  carajo: "carajo",
  cojones: "cojones",
  capullo: "capull[oa]s?",
  pelotudo: "pelotud[oa]s?",
  "me cago": "me cago",
  // "inútil" is plain Spanish for "useless", so it counts only aimed at someone.
  "eres un inútil": String.raw`(?:eres|sois|es|qu[ée]) (?:un[ao]? |tan |muy )?in[úu]til(?:es)?`,
};
const whole = (pattern: string) => String.raw`\b(?:${pattern})\b`;
// Slurs: a prompt with one swore, but no entry names them, so no slide shows one.
const SLUR = [`${AT_YOU}retarded`, String.raw`subnormal\w*`].map(whole);
const SWEAR_ENTRIES = SWEAR_WORDS.map((word) => new RegExp(whole(SWEAR_PATTERNS[word]), "iu"));
const SWEAR = new RegExp(
  [...SWEAR_WORDS.map((word) => whole(SWEAR_PATTERNS[word])), ...SLUR].join("|"),
  "iu",
);

// Words that say the user is fed up, without a swear: "bro", "seriously", "come on", "otra vez?!".
const FED_UP = new RegExp(
  [
    String.raw`\b(?:bro|bruh|dude|ugh+|argh+|smh)\b`,
    // "seriously" only as an outburst: "seriously?", "seriously!", or opening the prompt.
    String.raw`^\s*seriously\b|\bseriously\s*[?!]`,
    String.raw`\b(?:come on|are you (?:kidding|serious|joking)|what the (?:hell|heck)|why the (?:hell|heck)|for (?:god'?s|christ'?s|heaven'?s|fuck'?s) sake|how many times (?:do|have|must|should) i|i (?:already )?told you)\b`,
    String.raw`\b(?:again|for real)\s*[?!]{2,}`,
    String.raw`(?:\bboludo\b|¿\s*en serio|\ben serio\s*[?!]|\botra vez\s*[?!]|\bte lo (?:he )?dicho\b|\bte lo dije\b|\bcu[áa]ntas veces\b|\bpor dios\b|\bmadre m[íi]a\b|\bvenga ya\b|\bla concha\b)`,
    // Runs of punctuation: "!!!", "???", "?!".
    String.raw`[!?]{3,}|\?!|!\?`,
  ].join("|"),
  "iu",
);

// Please and thanks in English and Spanish, one pattern per entry of `POLITE_WORDS`, its spellings
// folded into it.
const POLITE_PATTERNS: Readonly<Record<(typeof POLITE_WORDS)[number], string>> = {
  thanks: "thanks|thx",
  "thank you": "thank you",
  please: "please|pls|plz",
  gracias: "gracias",
  "por favor": "por favor|porfa",
};
const POLITE_ENTRIES = POLITE_WORDS.map((word) => new RegExp(whole(POLITE_PATTERNS[word]), "iu"));
const THANKS = new RegExp(POLITE_WORDS.map((word) => whole(POLITE_PATTERNS[word])).join("|"), "iu");

/** Characters of a prompt read for its tone; what follows them is pasted, not the user's voice. */
const READ = 4000;

// What is not the user's own voice: code, quoted words and pasted or tagged blocks, then any word
// that is a link, a path or an identifier such as HEAVY_WAIT, v2 or SHA256.
const NOT_VOICE = [
  /```[\s\S]*?(?:```|$)/gu,
  /`[^`\n]*`/gu,
  /<([A-Za-z][\w-]*)[^>]*>[\s\S]*?<\/\1>/gu,
  /<[^>\n]*>/gu,
  /^>.*$/gmu,
  /"[^"\n]{1,200}"/gu,
  /“[^”\n]{1,200}”/gu,
];
const NOT_A_WORD = /^(?:https?:\/\/|~?\/|\.{1,2}\/)|[_\d]/u;

const voice = (text: string): string => {
  let rest = text.slice(0, READ);
  for (const pattern of NOT_VOICE) rest = rest.replace(pattern, " ");
  return rest
    .split(/\s+/u)
    .filter((word) => word && !NOT_A_WORD.test(word))
    .join(" ");
};

/**
 * Whether a prompt shouts: at least 12 letters, 80% of them capitals; or a run of three or more
 * words in capitals with 12 letters or more between them, such as "WHY IS THIS STILL BROKEN".
 */
const shouts = (text: string): boolean => {
  const letters = text.match(/\p{L}/gu) ?? [];
  if (letters.length >= 12) {
    const upper = letters.filter((letter) => letter !== letter.toLowerCase()).length;
    if (upper / letters.length >= 0.8) return true;
  }
  for (const run of text.match(/(?:(?<!\p{L})\p{Lu}{2,}(?!\p{L})[\s,.!?']*){3,}/gu) ?? []) {
    if ((run.match(/\p{L}/gu) ?? []).length >= 12) return true;
  }
  return false;
};

// How T3 Code's own messages between threads and its delegates' results begin, in any session.
const WRAPPERS = [/^\[T3 Code: the agent in /u, /^Delegated task \(/u];
// How the briefs an agent writes to the agents it delegates to begin, and T3 Code's requests for a
// branch name or a title. A person can type these too, so they count only in a session T3 Code drove.
const BRIEFS = [/^Act as the [\w -]{1,40} for this task\b/u, /^You generate concise /u];

/**
 * Whether an agent or a tool wrote a prompt in the user's place, so it has no tone of the user's.
 * `driven`: T3 Code started the session, so a brief may sit where the user's prompt would.
 */
export const byAgent = (text: string, driven: boolean): boolean => {
  const start = text.trimStart();
  return [...WRAPPERS, ...(driven ? BRIEFS : [])].some((pattern) => pattern.test(start));
};

/** Whether a session's `via` (Claude Code's entrypoint, Codex's originator) is T3 Code. */
export const viaT3 = (via: string | undefined): boolean => /^t3[- ]code$/iu.test(via ?? "");

/**
 * What wrote a turn's first message when the user did not: `pull` a pull request's update that
 * T3 Code watches, `schedule` a scheduled task, `agent` a message from another agent's thread,
 * `relay` a message sent through T3 Code's tools, `delegate` a delegated task's result, `task` a
 * background task's notification, `cancelled` background work cancelled by a restart.
 */
export const WAKE_KINDS = [
  "pull",
  "schedule",
  "agent",
  "relay",
  "delegate",
  "task",
  "cancelled",
] as const;
export type WakeKind = (typeof WAKE_KINDS)[number];

const WAKE_PREFIXES: readonly (readonly [RegExp, WakeKind])[] = [
  // Match T3 Code's watch wording so an ordinary request for a pull update stays a prompt.
  [/^Update on pull request #\d+ \(\S+\), which T3 Code is watching for you:/u, "pull"],
  [
    /^Pull request #\d+ \(\S+\) (?:was merged into [^\n]*|was closed without merging), so T3 Code stopped watching it\./u,
    "pull",
  ],
  [/^T3 Code stopped watching pull request #\d+ \(\S+\) because /u, "pull"],
  [/^\[T3 Code: scheduled task /u, "schedule"],
  [/^\[T3 Code: the agent in /u, "agent"],
  [/^\[T3 Code: this message came through T3 Code's tools/u, "relay"],
  [/^Delegated task node:/u, "delegate"],
  [/^<task-notification>/u, "task"],
  [
    /^Note: the (?:T3 server restarted|agent runtime process exited), and this background work was cancelled/u,
    "cancelled",
  ],
];

/** The kind of notification a message's text starts with, by its prefix alone; undefined for any other text. */
export const wakeKind = (text: string): WakeKind | undefined => {
  const start = text.trimStart();
  for (const [prefix, kind] of WAKE_PREFIXES) if (prefix.test(start)) return kind;
  return undefined;
};

/**
 * Who wrote a prompt: the user, an agent or a tool in the user's place (`byAgent`), or a
 * notification a harness wrote, with its kind (`wakeKind`).
 */
export type PromptAuthor =
  | { readonly by: "user" }
  | { readonly by: "agent" }
  | { readonly by: "wake"; readonly kind: WakeKind };

/**
 * Who wrote a prompt, from its text alone. A notification is a wake in any session, and wins over
 * `byAgent` where both know the prefix, so a delegated task's result is not the user's in either
 * of its forms: `Delegated task node:` is a wake, `Delegated task (` an agent's.
 * `driven`: T3 Code started the session (`viaT3`), so a brief may sit where the user's prompt would.
 */
export const writtenBy = (text: string, { driven }: { readonly driven: boolean }): PromptAuthor => {
  const kind = wakeKind(text);
  if (kind !== undefined) return { by: "wake", kind };
  return { by: byAgent(text, driven) ? "agent" : "user" };
};

/** How a prompt the user wrote reads: whether they yelled, shouted in capitals, swore, or said please or thanks. */
export const promptTone = (text: string): PromptTone => {
  const own = voice(text);
  const shouted = shouts(own);
  const swore = SWEAR.test(own);
  return {
    yelled: shouted || swore || FED_UP.test(own),
    shouted,
    swore,
    thanked: THANKS.test(own),
  };
};

// The indexes of the entries a prompt the user wrote matched, each once however often it appears.
const matched =
  (entries: readonly RegExp[]) =>
  (text: string): number[] => {
    const own = voice(text);
    return entries.flatMap((entry, index) => (entry.test(own) ? [index] : []));
  };

/**
 * The indexes into `SWEAR_WORDS` of the entries a prompt the user wrote matched, each once however
 * often it appears: "fuck this, fucking hell" is [fuck], "wtf, this is shit" is [wtf, shit]. Empty
 * when `promptTone` says it did not swear, or when it swore with a slur alone, which no entry names.
 */
export const promptSwears = matched(SWEAR_ENTRIES);

/**
 * The indexes into `POLITE_WORDS` of the entries a prompt the user wrote matched, each once however
 * often it appears: "thx, thanks!" is [thanks], "please fix it, thank you" is [thank you, please].
 * Empty exactly when `promptTone` says it did not thank.
 */
export const promptPolite = matched(POLITE_ENTRIES);
