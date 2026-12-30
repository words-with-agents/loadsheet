// How a prompt reads, in four flags, and who wrote it. The text is read once, where the prompt is
// parsed, and never kept.

import { adapters } from "whohosts/adapters";

/** What a prompt's tone says; `yelled` is true whenever `shouted` or `swore` is, or the prompt is plainly fed up. */
export interface PromptTone {
  readonly yelled: boolean;
  readonly shouted: boolean;
  readonly swore: boolean;
  readonly thanked: boolean;
}

// Swear words and insults in English and Spanish. Each one is an obvious sign the user is angry;
// words with a technical sense ("dumb component", "garbage collection", "useless re-render") count
// only aimed at the agent.
const SWEAR = new RegExp(
  [
    String.raw`\b(?:fuck\w*|f+u+c+k+\w*|fck\w*|wtf+|wth|stfu|ffs|omfg|fml)\b`,
    String.raw`\b(?:shit\w*|bullshit|crap(?:py)?|damn(?:it)?|goddamn\w*|dammit)\b`,
    String.raw`\b(?:stupid|idiot\w*|moron\w*|dumbass|asshole|bitch\w*|pissed|jesus christ)\b`,
    String.raw`\byou(?:'re| are|r)? (?:so |such an? |fucking |really |completely |totally )?(?:useless|dumb|stupid|an idiot|an? moron|incompetent|garbage|trash|pathetic|worthless|retarded)\b`,
    String.raw`\b(?:this|that|it)(?:'s| is) (?:so |fucking |total |complete |absolute )?(?:garbage|trash|bullshit|pathetic)\b`,
    String.raw`\b(?:mierda\w*|joder|j[oó]dete|jodid[oa]s?|jodas|coño|put[oa]s?|hostias?|cabr[oó]n\w*|gilipollas|idiotas?|imb[ée]cil\w*|est[úu]pid[oa]s?|pendej[oa]s?|carajo|cojones|capull[oa]s?|subnormal\w*|pelotud[oa]s?|me cago)\b`,
    // "inútil" is plain Spanish for "useless", so it counts only aimed at someone.
    String.raw`\b(?:eres|sois|es|qu[ée]) (?:un[ao]? |tan |muy )?in[úu]til(?:es)?\b`,
  ].join("|"),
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

const THANKS = /\b(?:thanks|thank you|thx|please|pls|plz|gracias|por favor|porfa)\b/iu;

/** Characters of a prompt read for its tone; what follows them is pasted, not the user's voice. */
const READ = 4000;

// What is not the user's own voice: code, quoted words and pasted or tagged blocks, then any word
// that is a link, a path or an identifier such as HEAVY_WAIT, v2 or SHA256.
const FENCED_CODE = /```[\s\S]*?(?:```|$)/gu;
const INLINE_CODE = /`[^`\n]*`/gu;
const QUOTE_LINE = /^>.*$/gmu;
const DOUBLE_QUOTED = /"[^"\n]{1,200}"/gu;
const CURLY_QUOTED = /“[^”\n]{1,200}”/gu;
const TAG_OPEN = /<([A-Za-z][\w-]*)(?![\w-])/gu;
const NOT_A_WORD = /^(?:https?:\/\/|~?\/|\.{1,2}\/)|[_\d]/u;
const UNICODE_LETTER = /\p{L}/gu;
const SHOUT_RUN = /(?:(?<!\p{L})\p{Lu}{2,}(?!\p{L})[\s,.!?']*){3,}/gu;

/** Linear replacement for `/<([A-Za-z][\w-]*)(?![\w-])[^>]*>[\s\S]*?<\/\1>/gu`. */
const stripTagPairs = (text: string): string => {
  if (!text.includes("<")) return text;
  const missing = new Set<string>();
  TAG_OPEN.lastIndex = 0;
  let out = "";
  let last = 0;
  let nextGt = -1;
  for (let match = TAG_OPEN.exec(text); match; match = TAG_OPEN.exec(text)) {
    if (TAG_OPEN.lastIndex > nextGt) {
      nextGt = text.indexOf(">", TAG_OPEN.lastIndex);
      if (nextGt === -1) break;
    }
    const tag = match[1]!;
    if (missing.has(tag)) continue;
    const close = `</${tag}>`;
    const end = text.indexOf(close, nextGt + 1);
    if (end === -1) {
      missing.add(tag);
      continue;
    }
    out += `${text.slice(last, match.index)} `;
    last = end + close.length;
    TAG_OPEN.lastIndex = last;
  }
  return last === 0 ? text : out + text.slice(last);
};

/** Linear replacement for `/<[^>\n]*>/gu`. */
const stripAngle = (text: string): string => {
  let i = text.indexOf("<");
  if (i === -1) return text;
  let out = "";
  let last = 0;
  let gt = -1;
  let nl = -1;
  let hasNl = true;
  while (i !== -1) {
    if (gt <= i) {
      gt = text.indexOf(">", i + 1);
      if (gt === -1) break;
    }
    if (hasNl && nl <= i) {
      nl = text.indexOf("\n", i + 1);
      if (nl === -1) hasNl = false;
    }
    if (!hasNl || gt < nl) {
      out += `${text.slice(last, i)} `;
      last = gt + 1;
      i = text.indexOf("<", last);
    } else {
      i = text.indexOf("<", nl + 1);
    }
  }
  return last === 0 ? text : out + text.slice(last);
};

const voice = (text: string): string => {
  let rest = text.length > READ ? text.slice(0, READ) : text;
  if (rest.includes("`")) {
    if (rest.includes("```")) rest = rest.replace(FENCED_CODE, " ");
    if (rest.includes("`")) rest = rest.replace(INLINE_CODE, " ");
  }
  if (rest.includes("<")) rest = stripAngle(stripTagPairs(rest));
  if (rest.includes(">")) rest = rest.replace(QUOTE_LINE, " ");
  if (rest.includes('"')) rest = rest.replace(DOUBLE_QUOTED, " ");
  if (rest.includes("“")) rest = rest.replace(CURLY_QUOTED, " ");
  return rest;
};

// One word in every ASCII alternative above starts with one of these triples. This test
// can only rule a match out. For example, "use" still needs the full insult check.
const triggers = new Uint8Array(1 << 15);
for (const prefix of [
  "fuc fuu ffu fff fck wtf wth stf ffs omf fml shi bul cra dam god stu idi mor dum ass bit pis jes",
  "use inc gar tra pat wor ret mie jod put hos cab gil imb est pen car coj cap sub pel cag inu",
  "bro bru dud ugh arg smh ser com kid jok hel hec sak tim tol aga rea bol vez dic dij cua dio mad ven con",
  "tha thx ple pls plz gra fav por",
]
  .join(" ")
  .split(" ")) {
  let key = 0;
  for (const letter of prefix) key = (key << 5) | (letter.charCodeAt(0) & 31);
  triggers[key] = 1;
}

// Mirror NOT_A_WORD without allocating tokens. A digit or underscore anywhere discards
// the entire token, including any capitals or possible matches already seen in it.
const quietAscii = (text: string): boolean => {
  let upper = 0;
  let start = 0;
  let capitals = 0;
  let prefix = 0;
  let skip = false;
  let candidate = false;
  for (let i = 0; i <= text.length; i++) {
    const code = i === text.length ? 32 : text.charCodeAt(i);
    if (code >= 128) return false;
    if (code === 32 || (code >= 9 && code <= 13)) {
      if (!skip) {
        upper += capitals;
        if (candidate || upper >= 10) return false;
      }
      start = i + 1;
      capitals = prefix = 0;
      skip = candidate = false;
      continue;
    }
    if (skip) continue;
    if (
      (code >= 48 && code <= 57) ||
      code === 95 ||
      (i === start &&
        (code === 47 ||
          (code === 126 && text.startsWith("~/", i)) ||
          (code === 46 && (text.startsWith("./", i) || text.startsWith("../", i))) ||
          (code === 104 && (text.startsWith("http://", i) || text.startsWith("https://", i)))))
    ) {
      skip = true;
      continue;
    }
    const lower = code | 32;
    if (lower >= 97 && lower <= 122) {
      if (code !== lower) capitals++;
      if (prefix < 1024) {
        prefix = (prefix << 5) | (code & 31);
        if (triggers[prefix]) candidate = true;
      }
    } else {
      prefix = 0;
      if ((code === 33 || code === 63) && (text[i - 1] === "!" || text[i - 1] === "?"))
        candidate = true;
    }
  }
  return true;
};

/**
 * Whether a prompt shouts: at least 12 letters, 80% of them capitals; or a run of three or more
 * words in capitals with 12 letters or more between them, such as "WHY IS THIS STILL BROKEN".
 */
const shouts = (text: string): boolean => {
  let letters = 0;
  let upper = 0;
  let ascii = true;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 128) {
      ascii = false;
      break;
    }
    if (code >= 65 && code <= 90) {
      letters += 1;
      upper += 1;
    } else if (code >= 97 && code <= 122) {
      letters += 1;
    }
  }
  if (ascii) {
    if (upper < 10) return false;
    if (letters >= 12 && upper / letters >= 0.8) return true;
    if (upper < 12) return false;
    for (const run of text.match(SHOUT_RUN) ?? []) {
      if ((run.match(UNICODE_LETTER) ?? []).length >= 12) return true;
    }
    return false;
  }
  const all = text.match(UNICODE_LETTER) ?? [];
  if (all.length >= 12) {
    let u = 0;
    for (let i = 0; i < all.length; i += 1) {
      const letter = all[i]!;
      if (letter !== letter.toLowerCase()) u += 1;
    }
    if (u / all.length >= 0.8) return true;
  }
  for (const run of text.match(SHOUT_RUN) ?? []) {
    if ((run.match(UNICODE_LETTER) ?? []).length >= 12) return true;
  }
  return false;
};

const hosts = adapters.flatMap(({ host, sessions }) => (sessions ? [{ host, sessions }] : []));

// How a host's own messages between threads and its delegates' results begin, in any session.
const WRAPPERS = hosts.flatMap(({ sessions }) => sessions.wrappers);
// How the briefs an agent writes to the agents it delegates to begin, and a host's requests for a
// branch name or a title. A person can type these too, so they count only in a session a host drove.
const BRIEFS = hosts.flatMap(({ sessions }) => sessions.briefs);

/**
 * Whether an agent or a tool wrote a prompt in the user's place, so it has no tone of the user's.
 * `driven`: a host started the session, so a brief may sit where the user's prompt would.
 */
export const byAgent = (text: string, driven: boolean): boolean => {
  const start = text.trimStart();
  for (let i = 0; i < WRAPPERS.length; i += 1) {
    if (WRAPPERS[i]!.test(start)) return true;
  }
  if (driven) {
    for (let i = 0; i < BRIEFS.length; i += 1) {
      if (BRIEFS[i]!.test(start)) return true;
    }
  }
  return false;
};

const hostKey = (name: string) => name.toLowerCase().replace(/[- ]/gu, "");
const HOST_NAMES = new Set(hosts.flatMap(({ host }) => [hostKey(host.id), hostKey(host.name)]));

/** Whether a session's `via` (Claude Code's entrypoint, Codex's originator) names a host that drives agents. */
export const viaHost = (via: string | undefined): boolean => HOST_NAMES.has(hostKey(via ?? ""));

/**
 * What wrote a turn's first message when the user did not: `pull` a pull request's update that
 * a host watches, `schedule` a scheduled task, `agent` a message from another agent's thread,
 * `relay` a message sent through a host's tools, `delegate` a delegated task's result, `task` a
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
  ...hosts.flatMap(({ sessions }) => sessions.wakes),
  [/^Delegated task node:/u, "delegate"],
  // With the task's title, or with neither title nor id, then its status and the id's last characters.
  [/^Delegated task (?:"[^\n]*" )?\[[a-z_]+\](?: in child thread \S+)? \(…/u, "delegate"],
  // With no result inline, for one task or for several.
  [/^Delegated task finished\. Read the result with task_status \{/u, "delegate"],
  [/^Delegated tasks finished\. Call task_status once per taskId in \[/u, "delegate"],
  [/^<task-notification>/u, "task"],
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
 * `driven`: a host started the session (`viaHost`), so a brief may sit where the user's prompt would.
 */
export const writtenBy = (text: string, { driven }: { readonly driven: boolean }): PromptAuthor => {
  const kind = wakeKind(text);
  if (kind !== undefined) return { by: "wake", kind };
  return { by: byAgent(text, driven) ? "agent" : "user" };
};

/** How a prompt the user wrote reads: whether they yelled, shouted in capitals, swore, or said please or thanks. */
export const promptTone = (text: string): PromptTone => {
  const rest = voice(text);
  if (quietAscii(rest)) return { yelled: false, shouted: false, swore: false, thanked: false };
  const own = rest
    .split(/\s+/u)
    .filter((word) => word && !NOT_A_WORD.test(word))
    .join(" ");
  const shouted = shouts(own);
  const swore = SWEAR.test(own);
  return {
    yelled: shouted || swore || FED_UP.test(own),
    shouted,
    swore,
    thanked: THANKS.test(own),
  };
};
