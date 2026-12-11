import { POLITE_WORDS, SWEAR_WORDS } from "@loadsheet/schema";
import { describe, expect, it } from "vite-plus/test";
import {
  byAgent,
  lengthsPassed,
  promptPolite,
  promptSwears,
  promptTone,
  viaT3,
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

describe("promptSwears", () => {
  const words = (text: string) => promptSwears(text).map((i) => SWEAR_WORDS[i]);

  it("names each list entry a prompt matched once, however often or in whatever form it was typed", () => {
    expect(words("fuck this, fucking hell, FUCK")).toEqual(["fuck"]);
    expect(words("wtf, this is shit")).toEqual(["wtf", "shit"]);
    expect(words("you're fucking useless, joder")).toEqual(["fuck", "you're useless", "joder"]);
  });

  it("hears no swear the user quoted, and keeps a slur out of the list while it still counts as one", () => {
    expect(words("why does the log say `wtf`?")).toEqual([]);
    expect(promptTone("you're retarded").swore).toBe(true);
    expect(words("you're retarded")).toEqual([]);
  });

  it("matches an entry exactly when promptTone hears a swear, outside slurs", () => {
    for (const text of [
      "this is bullshit",
      "joder, otra vez lo mismo",
      "eres un inútil",
      "you are so useless",
      "please fix the build",
      "come on, read the file",
    ])
      expect(promptSwears(text).length > 0).toBe(promptTone(text).swore);
  });
});

describe("promptPolite", () => {
  const words = (text: string) => promptPolite(text).map((i) => POLITE_WORDS[i]);

  it("names each entry a prompt matched once, its short spellings folded in", () => {
    expect(words("thx, thanks!")).toEqual(["thanks"]);
    expect(words("please fix it, thank you")).toEqual(["thank you", "please"]);
    expect(words("pls and plz")).toEqual(["please"]);
    expect(words("porfa, arréglalo. gracias")).toEqual(["gracias", "por favor"]);
  });

  it("matches an entry exactly when promptTone hears a thank-you", () => {
    for (const text of [
      "thanks",
      "por favor",
      "fix the build",
      "thankless work",
      "the `please` flag",
    ])
      expect(promptPolite(text).length > 0).toBe(promptTone(text).thanked);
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
    expect(viaT3("t3-code")).toBe(true);
    expect(viaT3("T3 Code")).toBe(true);
    expect(viaT3("cli")).toBe(false);
    expect(viaT3(undefined)).toBe(false);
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
      ["<task-notification>the tests finished</task-notification>", "task"],
      ["Note: the T3 server restarted, and this background work was cancelled", "cancelled"],
    ] as const;
    for (const [text, kind] of wakes) {
      expect(wakeKind(text), text).toBe(kind);
      expect(writtenBy(text, { driven: true }), text).toEqual({ by: "wake", kind });
      expect(writtenBy(`\n  ${text}`, { driven: false }), text).toEqual({ by: "wake", kind });
    }
    expect(new Set(wakes.map(([, kind]) => kind))).toEqual(new Set(WAKE_KINDS));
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
