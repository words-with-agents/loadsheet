import { describe, expect, it } from "vite-plus/test";
import {
  byAgent,
  lengthsPassed,
  promptTone,
  viaHost,
  wakeKind,
  WAKE_KINDS,
  writtenBy,
} from "../src/index.ts";

const yelled = (text: string) => promptTone(text).yelled;

describe("promptTone", () => {
  it("hears a yell in capitals, a swear, an insult or a fed-up word, in English and Spanish", () => {
    for (const text of [
      "WHY IS THIS STILL BROKEN",
      "wtf is this",
      "this is bullshit",
      "you are so useless",
      "bro, it's the same error",
      "seriously, the same bug",
      "come on, read the file",
      "how many times do I have to say it",
      "I already told you to stop",
      "again??",
      "it still fails!!!",
      "joder, otra vez lo mismo",
      "¿en serio? sigue roto",
      "otra vez?!",
      "te lo he dicho mil veces",
      "eres un inútil",
      "qué mierda es esto",
    ]) {
      expect(yelled(text), text).toBe(true);
    }
  });

  it("hears none in a calm prompt, in code, paths, tags, quotes or constants", () => {
    for (const text of [
      "Fix the failing test in the parser",
      "Add a README section about the CLI",
      "run `git commit -m 'fix shit'` and push",
      "```\nconsole.log('WTF')\n```\nwhy does this print?",
      "look at ~/work/fuck-it/index.ts",
      "<system-reminder>STOP DOING THAT RIGHT NOW</system-reminder> fix the test",
      "> you are useless\nthat's what the bot said, fix its prompt",
      "Set HEAVY_WAIT and CACHE_LAYOUT in the README",
      "the garbage collection is slow",
      "make the dumb component smaller",
      "Is the API ready? Ship it",
      "store the project id as a FK",
      "las búsquedas dan resultados inútiles",
      "he hablado con el tío de soporte",
      "I don't care about the scope seriously, run more agents",
      'the reviewer said "this looks stupid" about the marks',
    ]) {
      expect(yelled(text), text).toBe(false);
    }
  });

  it("tells capitals and swears apart, and hears please or thanks on its own", () => {
    expect(promptTone("FIX THE BUILD NOW PLEASE")).toEqual({
      yelled: true,
      shouted: true,
      swore: false,
      thanked: true,
    });
    expect(promptTone("damn, it broke")).toEqual({
      yelled: true,
      shouted: false,
      swore: true,
      thanked: false,
    });
    expect(promptTone("gracias, ahora haz el commit")).toEqual({
      yelled: false,
      shouted: false,
      swore: false,
      thanked: true,
    });
  });
});

describe("lengthsPassed", () => {
  it("names the length edges a turn passed, from its last length to its new one", () => {
    expect(lengthsPassed(undefined, 0)).toEqual([0]);
    expect(lengthsPassed(undefined, 45_000)).toEqual([0, 1]);
    expect(lengthsPassed(45_000, 125_000)).toEqual([2, 3]);
    expect(lengthsPassed(125_000, 130_000)).toEqual([]);
    expect(lengthsPassed(undefined, 3 * 3600_000)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });
});

describe("byAgent", () => {
  it("tells a brief an agent wrote to a delegated one from a prompt the user wrote", () => {
    for (const text of [
      "Act as the reviewer for this task. Read the diff",
      "[T3 Code: the agent in another thread sent this]",
      "Delegated task (from the parent thread): fix the build",
      "You generate concise thread titles",
    ]) {
      expect(byAgent(text, true), text).toBe(true);
    }
    for (const text of ["fix the build", "act as the reviewer and read the diff"]) {
      expect(byAgent(text, true), text).toBe(false);
    }
  });

  it("reads a role or a title request as the user's own outside a session T3 Code drove", () => {
    expect(byAgent("Act as the reviewer for this task. Please review the diff.", false)).toBe(
      false,
    );
    expect(byAgent("You generate concise commit messages from now on", false)).toBe(false);
    expect(byAgent("Delegated task (from the parent thread): fix the build", false)).toBe(true);
    expect(viaHost("t3-code")).toBe(true);
    expect(viaHost("T3 Code")).toBe(true);
    expect(viaHost("cli")).toBe(false);
    expect(viaHost(undefined)).toBe(false);
  });
});

describe("writtenBy", () => {
  it("keeps later classifications independent of changes to a returned label", () => {
    const options = { driven: false };
    for (const [text, by, replacement] of [
      ["fix the build", "user", "agent"],
      ["Delegated task (from the parent thread): fix the build", "agent", "user"],
    ] as const) {
      Reflect.set(writtenBy(text, options), "by", replacement);
      expect(writtenBy(text, options)).toEqual({ by });
    }
  });

  const user = { by: "user" };
  const agent = { by: "agent" };

  it("reads a prompt the user wrote as the user's, in any session", () => {
    for (const text of [
      "fix the build",
      "  please rename the helper",
      "<div> does not centre in the sidebar, can you look?",
      "act as the reviewer and read the diff",
      "Can you give me an update on pull request #12?",
    ]) {
      expect(writtenBy(text, { driven: true }), text).toEqual(user);
      expect(writtenBy(text, { driven: false }), text).toEqual(user);
    }
  });

  it("reads a brief as an agent's only in a session T3 Code drove", () => {
    for (const text of [
      "Act as the reviewer for this task. Read the diff",
      "You generate concise thread titles",
    ]) {
      expect(writtenBy(text, { driven: true }), text).toEqual(agent);
      expect(writtenBy(text, { driven: false }), text).toEqual(user);
    }
  });

  it("names the kind of each notification, driven or not", () => {
    const wakes = [
      [
        "Update on pull request #12 (acme/site), which T3 Code is watching for you: checks passed",
        "pull",
      ],
      [
        "Pull request #12 (acme/site) was merged into main, so T3 Code stopped watching it.",
        "pull",
      ],
      ["T3 Code stopped watching pull request #12 (acme/site) because it went quiet", "pull"],
      ["[T3 Code: scheduled task nightly-tidy fired]", "schedule"],
      ["[T3 Code: the agent in another thread sent this]", "agent"],
      ["[T3 Code: this message came through T3 Code's tools]", "relay"],
      ["Delegated task node: finished the build", "delegate"],
      [
        'Delegated task "Fix the build" [completed] in child thread thread:project:1:2 (…9f3a):\nDone',
        "delegate",
      ],
      ['Delegated task "Fix the build" [failed] (…9f3a). Use task_status', "delegate"],
      [
        "Delegated task [cancelled] in child thread thread:project:1:2 (…9f3a):\nStopped",
        "delegate",
      ],
      [
        'Delegated task finished. Read the result with task_status {"taskId":"node:delegated-task:1"}',
        "delegate",
      ],
      [
        'Delegated tasks finished. Call task_status once per taskId in ["node:1","node:2"]',
        "delegate",
      ],
      ["<task-notification>the tests finished</task-notification>", "task"],
      ["Note: the T3 server restarted, and this background work was cancelled", "cancelled"],
    ] as const;
    for (const [text, kind] of wakes) {
      expect(wakeKind(text), text).toBe(kind);
      expect(writtenBy(text, { driven: true }), text).toEqual({ by: "wake", kind });
      expect(writtenBy(`\n  ${text}`, { driven: false }), text).toEqual({ by: "wake", kind });
    }
    expect(new Set(wakes.map(([, kind]) => kind))).toEqual(new Set(WAKE_KINDS));
    for (const typed of [
      'Delegated task "Fix the build" to a subagent',
      "Delegated task [x] is done",
      "Delegated task finished. Read the result and merge it",
      "Delegated tasks finished. Call it a day",
    ])
      expect(wakeKind(typed), typed).toBeUndefined();
  });

  it("gives neither form of a delegated task's result to the user", () => {
    const result = "Delegated task (from the parent thread): fix the build";
    const node = "Delegated task node: fix the build";
    for (const driven of [true, false]) {
      expect(writtenBy(result, { driven })).toEqual(agent);
      expect(writtenBy(node, { driven })).toEqual({ by: "wake", kind: "delegate" });
    }
    // Each classifier alone still knows only its own form.
    expect(wakeKind(result)).toBeUndefined();
    expect(byAgent(node, true)).toBe(false);
  });
});

it("handles an unclosed long tag and excludes a complete tagged block", () => {
  const tag = "a".repeat(3_980);
  expect(promptTone(`<${tag}> thanks`).thanked).toBe(true);
  expect(promptTone("<foobar>thanks</foo>").thanked).toBe(true);
  expect(promptTone('<a-long_tag id="123">thanks</a-long_tag>').thanked).toBe(false);
});

it("strips tag pairs and angle brackets linearly on adversarial 4KB prompts", () => {
  // Parity on nested/overlapping tags and multi-line angle brackets.
  expect(promptTone("<a <b >thanks</a>").thanked).toBe(false);
  expect(promptTone("<a <b >thanks</b>").thanked).toBe(false);
  expect(promptTone("<a><b>thanks</b></a>").thanked).toBe(false);
  expect(promptTone("<a\nb>thanks<c>x").thanked).toBe(true);
  expect(promptTone("<> thanks").thanked).toBe(true);

  const adversarial = [
    `${"<a".repeat(1990)} thanks`,
    `${"<a> ".repeat(995)} thanks`,
    `${"<".repeat(3990)} thanks`,
    `${"<\n".repeat(1990)}a> thanks`,
    `${"<>".repeat(1990)} thanks`,
  ];
  const t0 = performance.now();
  for (let i = 0; i < 40; i += 1) {
    for (const prompt of adversarial) expect(promptTone(prompt).thanked).toBe(true);
  }
  expect(performance.now() - t0).toBeLessThan(300);
});

it("matches ASCII and Unicode shouting thresholds and voice quote stripping", () => {
  // ASCII thresholds: 11 letters (<12), 9/12 (75%), 10/12 (83%), 3-word run >= 12 letters vs < 12.
  expect(promptTone("ABCDEFGHIJK").shouted).toBe(false);
  expect(promptTone("ABCDEFGHIJKL").shouted).toBe(true);
  expect(promptTone("ABCDEFGHIjkl").shouted).toBe(false);
  expect(promptTone("ABCDEFGHIJkl").shouted).toBe(true);
  expect(promptTone("please check why THIS STILL FAILS right now").shouted).toBe(true);
  expect(promptTone("please check why AA BB CC fails right now").shouted).toBe(false);
  expect(promptTone("please check why REALLY LONG fails right now").shouted).toBe(false);

  // Unicode uppercase: accented Spanish, Cyrillic, and mixed non-ASCII + ASCII shout runs.
  expect(promptTone("¿QUÉ ESTÁ PASANDO AQUÍ?").shouted).toBe(true);
  expect(promptTone("ПОЧЕМУ ЭТО НЕ РАБОТАЕТ").shouted).toBe(true);
  expect(promptTone("café please check WHY THIS FAILS NOW").shouted).toBe(true);
  expect(promptTone("café normal text with áéíóú").shouted).toBe(false);

  // Curly quotes stripped like straight quotes.
  expect(promptTone("the reviewer said “this looks stupid” about it").swore).toBe(false);
  expect(promptTone("the reviewer said “WHY IS THIS BROKEN” about it").shouted).toBe(false);
});

it("agrees with Unicode verification at ASCII word, identifier and punctuation boundaries", () => {
  // This extra token forces Unicode verification, then drops out as an identifier.
  for (const text of [
    "Ship the patch",
    "ABCDEFGHIJab",
    "ABCDEFGHIab",
    "WHY IS THIS STILL BROKEN",
    "thanks_1 ../please /wtf ~/dammit https://test/!!!",
    "!!!_id HELLOWORLDXYZ4",
    "a.bRo...ok",
    "FUuuCCKK",
    "fffuuuck",
    "ffuck",
    "you're really useless",
    "this is absolute garbage",
    "I already v2 told you",
    "come\ton",
    "for real!!",
    "again ??",
    "really?!",
    "!?ok",
    "what???",
    "no!!",
    "seriously",
    "thank\nyou",
    "me cago",
    "otra vez?",
    "te lo he dicho",
    "por favor",
    "es inutil",
    "en serio!",
    "¡gracias!",
    "qué inútil",
    "¿en serio?",
    "coño",
    "ΑΒΓΔΕΖ ΗΘΙΚΛΜ",
    "ありがとう",
    "ok `thanks`",
    "<tag>damn</tag>",
    '"bro"',
    "> thanks\nOK",
  ]) {
    expect(promptTone(text), text).toStrictEqual(promptTone(text + " é1"));
  }
});
