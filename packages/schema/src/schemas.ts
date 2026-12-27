// Stays whole: a table of declarations, one schema per type, that reads and is checked as a unit.
// Valibot schemas for the types in types.ts. Each description repeats a doc comment there, and the
// assertions at the bottom fail to compile when a schema and its type disagree.
// Scan and Report use loose objects so a reader keeps keys a newer writer added; Config uses strict
// objects so a typo is an error.
import * as v from "valibot";
import { isCalendarDay, RULES, SIGNALS } from "./helpers.ts";
import { getReportParts, lazySchema } from "./report-schema.ts";
import type { Cell, Config, Item, Report, RuleId, Scan, SessionCell } from "./types.ts";

/** @internal */
export { isCalendarDay };

type DocNode =
  | string
  | {
      readonly _?: string;
      readonly item?: DocNode;
      readonly items?: readonly DocNode[];
      readonly entries?: Readonly<Record<string, DocNode>>;
    };

type AnySchema = v.GenericSchema<unknown, unknown>;
type AnyAction = v.PipeAction<unknown, unknown, v.BaseIssue<unknown>>;

interface InspectableSchema {
  readonly type?: string;
  readonly pipe?: readonly [AnySchema, ...AnyAction[]];
  readonly entries?: Readonly<Record<string, AnySchema>>;
  readonly item?: AnySchema;
  readonly items?: readonly AnySchema[];
  readonly wrapped?: AnySchema;
}

const describe = <S extends v.GenericSchema>(schema: S, text: string) =>
  v.pipe(schema, v.description(text));

const applyPipe = (base: AnySchema, actions: readonly AnyAction[], text?: string): AnySchema => {
  let out: AnySchema = base;
  for (const action of actions) out = v.pipe(out, action);
  return text === undefined ? out : v.pipe(out, v.description(text));
};

const attachDocs = (schema: AnySchema, doc: DocNode): AnySchema => {
  const node = schema as unknown as InspectableSchema;
  if (node.type === "optional" && !node.pipe && node.wrapped) {
    return v.optional(attachDocs(node.wrapped, doc));
  }
  if (typeof doc === "string") {
    return v.pipe(schema, v.description(doc));
  }
  if (node.pipe) {
    const [head, ...actions] = node.pipe;
    const innerDoc =
      doc.item !== undefined || doc.items !== undefined || doc.entries !== undefined
        ? { item: doc.item, items: doc.items, entries: doc.entries }
        : undefined;
    const nextHead = innerDoc ? attachDocs(head, innerDoc) : head;
    return applyPipe(nextHead, actions, doc._);
  }
  let next: AnySchema = schema;
  if (doc.entries && node.entries && (node.type === "loose_object" || node.type === "object")) {
    const mapped: Record<string, AnySchema> = {};
    for (const [key, entry] of Object.entries(node.entries)) {
      const childDoc = doc.entries[key];
      mapped[key] = childDoc === undefined ? entry : attachDocs(entry, childDoc);
    }
    next = node.type === "object" ? v.object(mapped) : v.looseObject(mapped);
  } else if (doc.item !== undefined && node.type === "array" && node.item) {
    next = v.array(attachDocs(node.item, doc.item));
  } else if (doc.items !== undefined && node.type === "strict_tuple" && node.items) {
    const mapped = node.items.map((entry, index) => {
      const itemDoc = doc.items![index];
      return itemDoc === undefined ? entry : attachDocs(entry, itemDoc);
    });
    next = v.strictTuple(mapped as [AnySchema, ...AnySchema[]]);
  }
  return doc._ === undefined ? next : v.pipe(next, v.description(doc._));
};

const buildDocs = () => {
  const DAY_DOC = "A UTC calendar day, written YYYY-MM-DD.";
  const GRADE_DOC =
    "How well a harness provides a signal: read directly, inferred from indirect evidence, or not at all.";
  const SCOPE_DOC = "Where it is installed: the user's home, a project, or a plugin.";
  const ID_DOC = "A piece of context's id, `${kind}:${name}`.";
  const PROJECT_DOC =
    "The project the sessions ran in: `owner/repo`, a folder under the home directory (`~/...`), an absolute path outside it, or `unknown`.";

  const REF_DOCS: DocNode = {
    _: "Names one piece of context.",
    entries: {
      kind: "What the piece of context is.",
      name: "Its name, unique within its kind.",
    },
  };

  const TOKENS_DOCS: DocNode = {
    _: "A token count and whether it was measured from a harness's usage or estimated from characters.",
    entries: {
      value: "The number of tokens.",
      basis: "measured: from usage a harness reported; estimated: from a character count.",
    },
  };

  const CHARS_DOCS: DocNode = {
    _: "A size in characters, split into what every session pays and what only a session that invokes it pays.",
    entries: {
      listed:
        "Characters it puts in the context of every session that lists or loads it: a skill's or subagent's name and description, an instruction file's whole text, an MCP server's instructions.",
      body: "Characters loaded only when it is invoked: the rest of a skill's or subagent's file; 0 for instruction files and MCP servers.",
    },
  };

  const SETTINGS_DOCS: DocNode = {
    _: "What a harness's settings and environment set, as derived values: never a setting's text or an environment variable's value.",
    entries: {
      settingsPath: "The active settings.json, only when it can be named relative to home.",
      cacheTtl: "How long the main conversation's prompt cache lives, as the settings set it.",
      cacheTtlFrom:
        "Which knob set cacheTtl, such as `settings.promptCacheTtl`, `env.FORCE_PROMPT_CACHING_5M` or `default`.",
      subagentCacheTtl: "How long a subagent's prompt cache lives, as the settings set it.",
      caching: "Whether prompt caching is on or turned off.",
      cachingFrom:
        "Which variable turned caching off, such as `settings.env.DISABLE_PROMPT_CACHING`; absent when it is on.",
      retentionDays: "Days the harness keeps a transcript before it deletes it.",
      docMaxBytes: "The most bytes of an instruction file the harness reads.",
      autoCompact: "Whether the harness compacts a conversation on its own when its context fills.",
      autoCompactWindow: "The context size in tokens at which the harness compacts on its own.",
      skillOverrides:
        "The skill names Claude Code's `skillOverrides` sets, sorted; absent when it sets none.",
    },
  };

  const BACKFILL_DOCS: DocNode = {
    _: "What one session store added to a harness's usage, for sessions whose own files are gone.",
    entries: {
      store: "The store, by name, such as `statev2.sqlite`.",
      firstDay: "The first day it added usage on.",
      lastDay: "The last day it added usage on.",
      sessions: "Conversations it added, subagents' included.",
    },
  };

  const COVERAGE_DOCS: DocNode = {
    _: "What one harness on one machine could tell.",
    entries: {
      machine: "The machine's name.",
      harness: "The harness id.",
      installed: "Whether the harness's home exists on that machine.",
      sessions: "Sessions found in the window.",
      versions: "Harness versions seen in those sessions.",
      firstDay: "The first day with a session.",
      lastDay: "The last day with a session.",
      signals: {
        _: "How well each signal is provided.",
        entries: Object.fromEntries(SIGNALS.map((signal) => [signal, GRADE_DOC])),
      },
      contextWindow:
        "The model's context window in tokens, as the harness reports it in its latest session or, failing that, its settings; absent when unknown.",
      settings: {
        ...SETTINGS_DOCS,
        _: "What the harness's settings and environment set, as derived values, never their text; absent when the harness reads none.",
      },
      unread:
        "The session stores of this harness that could not be read, by name, such as `opencode.db`; absent when every store was read.",
      backfill: {
        _: "The session stores that filled in this harness's sessions whose own files are gone, each with the days and sessions it added; absent when none did.",
        item: BACKFILL_DOCS,
      },
    },
  };

  const AGENT_IDENTITY_DOCS = {
    harness: "The harness id.",
    id: "The thread, as a thread cell's `id`.",
    agent: "The subagent, as an activity cell's `agent`.",
  };

  const USAGE_DOCS: DocNode = {
    _: "A machine's or a Report's usage history: sessions, tokens, turns, hours, tools, skills, rate limits and pull requests as counters, and threads with their titles.",
    entries: {
      sessions: {
        _: "Session counters.",
        item: {
          _: "Additive session counters for one project, harness, day, entrypoint and thread.",
          entries: {
            day: "The day the sessions started.",
            harness: "The harness id.",
            via: "The entrypoint or originator that started the sessions.",
            project: PROJECT_DOC,
            thread: "Whether these are main conversations or subagents' conversations.",
            sessions: "Sessions started; a subagent's conversation counts as one.",
            compacted: "Of those sessions, how many compacted their context at least once.",
            compactions: "Compactions in those sessions, automatic and manual.",
            manualCompactions: "Of those compactions, how many the user asked for.",
            spoke:
              "Of those sessions, how many had at least one prompt the user wrote themselves, not one an agent wrote in their place, such as a brief to a delegated agent. Absent means 0.",
            yelled:
              "Of those sessions, how many had at least one prompt where the user yelled, as `yelled` on turn cells counts it. Absent means 0.",
          },
        },
      },
      tokens: {
        _: "Token counters.",
        item: {
          _: "Additive token counters for one project, harness, day, entrypoint, thread and model.",
          entries: {
            day: "The day the requests were made.",
            harness: "The harness id.",
            via: "The entrypoint or originator that started the sessions.",
            project: PROJECT_DOC,
            thread:
              "Whether the requests came from main conversations or subagents' conversations.",
            model: "The model the requests went to, as the harness names it.",
            requests: "Model requests counted.",
            input:
              "Input tokens sent without the prompt cache: neither read from it nor written to it.",
            output: "Output tokens, reasoning included.",
            reasoning: "Of the output tokens, how many were reasoning.",
            cacheRead: "Input tokens read from the prompt cache.",
            cacheWrite: "Input tokens written to the prompt cache.",
            cacheWrite5m:
              "Of the cache writes, the tokens written to a cache that lives 5 minutes.",
            cacheWrite1h:
              "Of the cache writes, the tokens written to a cache that lives 1 hour; with cacheWrite5m at most cacheWrite, and the rest of unknown lifetime.",
            cacheRewrite:
              "Five-minute cache writes 5 to 60 minutes after a request to the same model in the conversation: possible reuse with a longer cache, not guaranteed hits.",
            unsplit:
              "Tokens whose split into input, output and cache is unknown, counted in no other counter. Absent means 0.",
            activeSeconds:
              "Seconds of work before these requests: each request adds the time since its conversation's previous request when that is at most 300 seconds. Absent means 0.",
          },
        },
      },
      turns: {
        _: "Turn counters; absent when no harness read reports turns.",
        item: {
          _: "Additive turn counters for one project, harness, day, entrypoint and thread. A turn is one prompt and the work the agent did for it.",
          entries: {
            day: "The day the turns started.",
            harness: "The harness id.",
            via: "The entrypoint or originator that started the sessions.",
            project: PROJECT_DOC,
            thread: "Whether the turns were in main conversations or subagents' conversations.",
            turns: "Turns started.",
            interrupted: "Of those turns, how many the user interrupted.",
            timed: "Of those turns, how many have a measured duration.",
            durationMs: "The summed duration of the timed turns, in milliseconds.",
            toolCalls: "Tool calls the model made in those turns.",
            withSubagents: "Of those turns, how many started at least one subagent.",
            longer:
              "Timed turns by length: entry i counts the turns that ran at least `TURN_LENGTH_SECONDS[i]` seconds (0, 30 s, 1, 2, 5, 10, 20, 30 and 60 minutes, 2 hours), so the first is every timed turn whose length was followed and the entries never rise. Absent when no turn's length was followed.",
            spoke:
              "Of those turns, how many began with a prompt the user wrote themselves, not one an agent wrote in their place. Only these prompts have a tone. Absent means 0.",
            yelled:
              'Of those turns, how many began with a prompt where the user yelled: in capitals, with a swear word or insult, or with a word that says they are fed up, such as "wtf" or "bro". Absent means 0.',
            shouted:
              "Of the yelled prompts, how many were written mostly in capitals. Absent means 0.",
            swore: "Of the yelled prompts, how many had a swear word or an insult. Absent means 0.",
            thanked:
              "Of those turns, how many began with a prompt that said please or thanks. Absent means 0.",
          },
        },
      },
      hours: {
        _: "Activity by hour of the day; absent when no harness read reports it.",
        item: {
          _: "Additive activity counters for one harness, day, hour and thread.",
          entries: {
            day: "The UTC day.",
            hour: "The UTC hour of the day, 0 to 23.",
            harness: "The harness id.",
            thread: "Whether the activity was in main conversations or subagents' conversations.",
            requests: "Model requests made in that hour.",
            turns: "Turns started in that hour.",
            activeSeconds:
              "Seconds of work in that hour, as token cells count `activeSeconds`; divided by 3,600, how many conversations ran at once on average. Absent means 0.",
          },
        },
      },
      tools: {
        _: "Tool calls by tool; absent when no harness read reports them.",
        item: {
          _: "Additive tool-call counters for one harness, day, thread and tool.",
          entries: {
            day: "The day of the calls.",
            harness: "The harness id.",
            thread:
              "Whether the calls were made in main conversations or subagents' conversations.",
            tool: "The tool: a built-in tool's name, `mcp:<server>` for any tool of an MCP server, or `other` for a name loadsheet does not keep.",
            calls: "Calls made.",
            unattributedMcp: "Calls to MCP tools whose server could not be verified.",
          },
        },
      },
      skills: {
        _: "Skill invocations by project; absent when no harness read reports them.",
        item: {
          _: "Additive skill-invocation counters for one harness, day, via, project, thread and skill.",
          entries: {
            day: "The day of the invocations.",
            harness: "The harness id.",
            via: "The entrypoint or originator that started the sessions.",
            project: PROJECT_DOC,
            thread:
              "Whether the invocations were in main conversations or subagents' conversations.",
            item: "The skill invoked, `skill:<name>`.",
            calls: "Invocations, by the model or the user.",
          },
        },
      },
      limits: {
        _: "Rate-limit readings; absent when no harness read reports them.",
        item: {
          _: "One harness's rate-limit window on one day: the latest reading of how much of it is used, and how often the limit was hit. A gauge, not a sum: merging two keeps the later reading and the higher peak, and sums `reached`.",
          entries: {
            day: "The day of the readings.",
            harness: "The harness id.",
            windowMinutes:
              "The window's length in minutes, such as 300 or 10080; 0 when the harness does not say.",
            usedPercent:
              "The share of the window used at the latest reading, in percent; absent when there was none.",
            at: "When the latest reading was taken, in seconds since the epoch with millisecond precision; absent with usedPercent.",
            resetsAt:
              "When the window resets, as of the latest reading, in seconds since the epoch; absent when unknown.",
            peakUsedPercent:
              "The highest share used at any reading that day, in percent; absent with usedPercent.",
            reached: "How many times the limit was reached.",
          },
        },
      },
      threads: {
        _: "Tokens by thread; absent when no harness read keeps its threads apart.",
        item: {
          _: "One thread's tokens on one day: a conversation with its subagents, as the harness keeps it apart.",
          entries: {
            day: "The day of the requests.",
            harness: "The harness id.",
            via: "The entrypoint, as a session cell's.",
            project: "The project, as a session cell's.",
            id: "A hash of the harness's id for the thread, never the id itself: the same for its subagents.",
            requests: "Model requests made.",
            tokens:
              "Input, output, cache read and cache write tokens, and those whose split is unknown.",
          },
        },
      },
      titles: {
        _: "The titles of the threads in `threads` that have one; absent when none has.",
        item: {
          _: "A thread's title, as its harness or the host names it. It stays on the machines that read it.",
          entries: {
            harness: "The harness id.",
            id: "The thread, as a thread cell's `id`.",
            title: "The title, on one line.",
          },
        },
      },
      pulls: {
        _: "Pull requests agents opened; absent when no app read reports them.",
        item: {
          _: "Additive counters for the pull requests agents opened in one repository, harness, entrypoint, model and day, each counted once, under the agent that first linked it. States are as last known: GitHub's when it was asked, else the app's last copy.",
          entries: {
            day: "The day the pull requests were opened: GitHub's creation day when it was asked, else the day an agent first linked each one.",
            harness: "The harness of the agent that first linked them.",
            via: "The app the agent ran in, such as `paseo`.",
            project: "The repository, `owner/repo`.",
            model: "The model of the agent that first linked them, as the harness names it.",
            pulls: "Pull requests counted.",
            merged: "Of those, how many were merged.",
            closed: "Of those, how many were closed without merging.",
            open: "Of those, how many are still open.",
            stale:
              "Of the open ones, how many were last seen open more than 7 days before the scan, with no answer from GitHub since: their state is likely out of date.",
            mergeSeconds: "The summed time from opening to merging of the merged ones, in seconds.",
            mergedIn1h: "Of the merged ones, how many merged within an hour of opening.",
            mergedIn1d:
              "Of the merged ones, how many merged within a day of opening; includes mergedIn1h.",
            checked:
              "Of the pull requests, how many GitHub answered for: the commit counters cover these only.",
            checkedMerged:
              "Of the merged ones, how many GitHub answered for: the share of them that is oneShot.",
            commits: "Commits in the checked pull requests.",
            commitsAfterOpen:
              "Of those commits, how many were written after the pull request was opened, by their author date.",
            oneShot:
              "Of the checked pull requests that were merged, how many got no commit written after they were opened.",
          },
        },
      },
      activity: {
        _: "Each conversation's runs of requests in the scan's last three days; absent when no harness read times its requests. A Scan keeps only those days, and a Report the runs of its Scans.",
        item: {
          _: "One conversation's work in the last three days of a scan, as runs of model requests: what the Activity page draws.",
          entries: {
            harness: "The harness id.",
            id: "The thread, as a thread cell's `id`.",
            via: "The entrypoint, as a session cell's.",
            agent:
              "A hash of the subagent's own id when a subagent made the requests; absent for the thread's main conversation.",
            project: "The project, as a session cell's.",
            model: "The model, as the harness names it.",
            runs: "Runs of requests at most 300 seconds apart, oldest first, flattened: the first request's time, the last request's time, both in seconds since the epoch, and the requests made.",
          },
        },
      },
      agents: {
        _: "Known types of subagents in `activity` and of their openers.",
        item: {
          _: "A subagent whose type is known.",
          entries: { ...AGENT_IDENTITY_DOCS, type: "Its type, such as `Explore`." },
        },
      },
      agentTree: {
        _: "Known subagent ancestry. Each parent names another node of the same harness and thread.",
        item: {
          _: "A node in a thread's known subagent ancestry.",
          entries: {
            ...AGENT_IDENTITY_DOCS,
            parent:
              "The subagent that opened it, as that one's `agent`; absent when the thread itself opened it, or when the transcript does not say.",
          },
        },
      },
      subagents: {
        _: "Subagent requests by type and model in the scan's window; absent when no subagent's type is known. A Scan's alone, for the rules: a Report leaves it out.",
        item: {
          _: "Subagent requests of one type and model, on the day of each run's first request, with their prompts' size: what the oversized-subagent rule judges.",
          entries: {
            day: "The UTC day.",
            harness: "The harness id.",
            via: "The entrypoint, as a session cell's.",
            type: "The subagent's type, such as `Explore`, as the call that started it named it.",
            model: "The model, as the harness names it.",
            requests: "Requests made.",
            context: "Input and cache tokens, summed over the requests: the prompts' size.",
          },
        },
      },
      wakes: {
        _: "Turns a notification started, by thread and kind, in the scan's window; absent when no harness read reports them. A Scan's alone, for the rules.",
        item: {
          _: "Turns a notification of one kind started in one thread on a day, rather than the user: what the pull-waiting rule judges.",
          entries: {
            day: "The UTC day the notification was written.",
            harness: "The harness id.",
            via: "The entrypoint, as a session cell's.",
            id: "The thread, as a thread cell's `id`.",
            kind: "What wrote it: pull, schedule, agent, relay, delegate, task or cancelled.",
            wakes: "Turns it started.",
          },
        },
      },
      pullSpend: {
        _: "Pull requests by day with the spend after their link, in the scan's window; absent when no store reports them. A Scan's alone, for the rules.",
        item: {
          _: "The pull requests agents opened on a day and what their threads spent after linking them: the pull-waiting rule's evidence.",
          entries: {
            day: "The UTC day the pull requests were opened.",
            harness: "The harness of the thread that linked them.",
            via: "The entrypoint, as a session cell's.",
            pulls: "Pull requests counted.",
            joined: "Of those, the ones whose thread was found with its runs and prompts.",
            tokens: "Tokens those threads spent after the link, before the user's next prompt.",
          },
        },
      },
    },
  };

  const ruleDocs: Record<RuleId, string> = {
    "invisible-skill": "A skill listed without its description in most sessions.",
    "dead-skill": "A skill listed for weeks and never invoked.",
    "manual-only": "A model-invocable skill only the user invokes.",
    "expensive-description": "A skill whose listing entry is longer than it should be.",
    "dead-pack": "A pack none of whose skills is used.",
    duplicate: "The same piece of context installed more than once.",
    "heavy-instructions": "An instruction file larger than it should be.",
    "dated-prompt": "A skill or instruction file with prompt patterns written for older models.",
    "missing-reference": "A skill or instruction file that names files that are not there.",
    "idle-mcp": "An MCP server listed and never called.",
    "harness-mismatch": "Context installed for a harness that is not used.",
    drift: "The same piece of context differs between machines.",
    "short-history": "Too little history to judge.",
    "cache-ttl": "Claude Code's prompt cache kept 5 minutes on recent days.",
    "cache-off": "No request read the prompt cache.",
    "heavy-memory": "An auto memory index longer than it should be.",
    "stale-memory": "Memories that look like dated state and have not changed in 30 days.",
    "heavy-skill": "A skill whose body is long and loaded often.",
    "oversized-subagent": "A subagent type whose requests carry a large context on one model.",
    "pull-waiting": "Threads that pull-request notifications keep waking.",
    "unparsed-frontmatter": "A skill or subagent whose frontmatter is not valid YAML.",
    "dead-override": "A Claude Code skillOverrides entry for a skill not observed on its machine.",
  };

  const ruleEntryDocs: Record<RuleId, Readonly<Record<string, string>>> = {
    "invisible-skill": {
      minSessions: "Least sessions that listed it, default 5.",
      bareShare: "Least share of those that listed it bare, default 0.5.",
    },
    "dead-skill": {
      minSessions: "Least sessions that listed it, default 20.",
      minDays: "Least days of history, default 14.",
    },
    "manual-only": { minUserUses: "Least user invocations, default 3." },
    "expensive-description": { maxChars: "Most listed characters, default 300." },
    "dead-pack": { minSkills: "Least skills in the pack, default 5." },
    duplicate: {},
    "heavy-instructions": { maxChars: "Most characters, default 12000." },
    "dated-prompt": {
      minPressure:
        "Least pressure signals in one file, default 3; one scaffold or fossil is enough.",
    },
    "missing-reference": {},
    "idle-mcp": { minSessions: "Least sessions that listed it, default 20." },
    "harness-mismatch": {
      minSessions: "A harness with fewer sessions in the window counts as unused, default 1.",
    },
    drift: {},
    "short-history": { minDays: "Least days of history, default 30." },
    "cache-ttl": {},
    "cache-off": {},
    "heavy-memory": {
      maxLines: "Most lines, default 30.",
      maxChars: "Most characters, default 4000.",
    },
    "stale-memory": { minFiles: "Least stale memories in one folder, default 1." },
    "heavy-skill": {
      maxChars: "Most body characters, default 6000.",
      minLoads: "Least loads in the window, default 20.",
    },
    "oversized-subagent": {
      maxContext: "Most mean context tokens per request, default 100000.",
      minRequests: "Least requests in the window, default 500.",
    },
    "pull-waiting": {
      maxWakes: "Most pull-request wakes per woken thread, default 8.",
      minThreads: "Least woken threads in the window, default 10.",
    },
    "unparsed-frontmatter": {},
    "dead-override": {},
  };

  const RESOLVED_CONFIG_DOCS: DocNode = {
    _: "The config it ran with.",
    entries: {
      window: "Days of history read.",
      usageWindow:
        "Days of usage history kept, when `loadsheet usage --days` set them; absent, usage keeps every day the machines have a record of.",
      harnesses: "Only these harness ids were read, when set.",
      via: {
        _: "The entrypoint filter.",
        entries: {
          include: "Only sessions from these entrypoints were read, when not empty.",
          exclude: "Sessions from these entrypoints were skipped.",
        },
      },
      ignore: {
        _: "Item ids never reported.",
        item: ID_DOC,
      },
      rules: {
        _: "Each rule, whether it runs, and its thresholds.",
        entries: Object.fromEntries(
          RULES.map((rule) => [
            rule,
            {
              _: ruleDocs[rule],
              entries: { enabled: "Whether the rule runs.", ...ruleEntryDocs[rule] },
            },
          ]),
        ),
      },
    },
  };

  const LINE_DOCS: DocNode = {
    _: "One piece of context on a harness's sheet, aggregated over machines.",
    entries: {
      item: "Its id.",
      ref: { ...REF_DOCS, _: "Its kind and name." },
      scope: "Where it is installed; absent when it is no longer installed on any machine read.",
      pack: "Where it came from.",
      managedBy: "What installed it; absent when it is no longer installed on any machine read.",
      machines: "Machines where it is installed or was seen; empty in pack mode.",
      listings: {
        _: "Machine-local listing measurements used for fleet projections.",
        item: {
          entries: {
            machine: "The machine with this install.",
            scope: SCOPE_DOC,
            path: "The file or folder of this install.",
            listed: "Characters in the listing.",
            pack: "Where it came from.",
          },
        },
      },
      path: "Its file or folder, relative to the home directory or the project; absent when it is no longer installed on any machine read.",
      chars: {
        ...CHARS_DOCS,
        _: "Its size in characters; body is 0 when it is no longer installed, because nothing is left to measure.",
      },
      tokens: { ...TOKENS_DOCS, _: "What it adds to every session's context." },
      exposure: {
        _: "How many sessions it was in.",
        entries: {
          sessions: "Sessions that listed or loaded it.",
          share: "Those sessions as a share, 0 to 1, of the harness's sessions.",
          bare: "Of those sessions, how many listed it without its description.",
        },
      },
      use: {
        _: "How often it was invoked.",
        entries: {
          byModel: "Times the model invoked it.",
          byUser: "Times the user invoked it.",
          lastUsed: "The start day of the last session that invoked it.",
        },
      },
      description:
        "A skill's or subagent's description, the text the harness lists for it; absent for other kinds. A Report shared through loadsheet.dev carries none.",
    },
  };

  const FIX_DOCS: DocNode = {
    _: "One change the user's agent should make.",
    entries: {
      machine:
        "The machine to change; absent in pack mode, where the change goes to the pack's source.",
      harnesses:
        "Harnesses this edit applies to, when recorded per edit rather than only on the finding.",
      action: "What to do.",
      path: "The file or folder to change, relative to the home directory or the project.",
      run: "The exact command, when one exists.",
      managedBy:
        "For shorten: the installer of a file not made by hand, whose next update replaces it, so the change goes to its source.",
      pack: "For shorten, with managedBy: the source the installer copies the file from, a plugin name, `owner/repo`, or a fleetrc source.",
      set: {
        _: "The key and value to set, for set and hide-from-model.",
        entries: {
          key: "The key to set.",
          value: "The value to set it to.",
        },
      },
    },
  };

  const FINDING_DOCS: DocNode = {
    _: "Something a rule found.",
    entries: {
      id: "A stable id, `${rule}:${item ?? pack ?? harness}`, then `:${via}` for a finding about one entrypoint.",
      rule: "The rule that found it: a RuleId, or the id of a rule a newer loadsheet added.",
      level: "How strongly it asks for action.",
      item: "The item it is about; absent for pack-level and harness-level findings such as dead-pack and short-history.",
      pack: "The pack it is about, for dead-pack.",
      via: "The entrypoint it is about, for cache-ttl.",
      where: {
        _: "Where it applies; empty in pack mode.",
        item: {
          _: "A machine and harness.",
          entries: {
            machine: "The machine's name.",
            harness: "The harness id.",
          },
        },
      },
      frontmatterFiles: {
        _: "Local frontmatter diagnostics, not edits. Omitted from shared reports.",
        item: {
          entries: {
            machine: "The affected machine; absent in pack mode.",
            harness: "The harness id.",
            path: "The affected file or skill folder.",
            status: "Whether the lenient parser could read this copy.",
          },
        },
      },
      evidence: "The numbers the rule judged on.",
      savesTokens: { ...TOKENS_DOCS, _: "Tokens it would save per session." },
      fixes: {
        _: "Changes that resolve it.",
        item: FIX_DOCS,
      },
    },
  };

  const SKIPPED_DOCS: DocNode = {
    _: "A rule that did not run on a harness, and why.",
    entries: {
      rule: "The rule: a RuleId, or the id of a rule a newer loadsheet added.",
      harness: "The harness id.",
      reason:
        "missing-signal: the harness does not provide a signal the rule needs; not-enough-data: too few sessions.",
      missing: {
        _: "The signals it needs and the harness does not provide.",
        item: "A kind of evidence a harness's transcripts can provide.",
      },
    },
  };

  const REPORT_DOCS: DocNode = {
    _: "What loadsheet found: one sheet per harness and the findings, with no text but thread titles.",
    entries: {
      schema: "The schema version, 1.",
      tool: "The tool and version that wrote it, such as loadsheet@0.0.1.",
      generatedAt: "When it was generated, as an ISO 8601 timestamp.",
      mode: "local: this machine; fleet: several machines; pack: a public pack, without usage.",
      source: "In pack mode, the directory name or GitHub URL read.",
      machines: {
        _: "The machines read; empty in pack mode.",
        item: {
          _: "A machine a Report read from.",
          entries: {
            name: "The machine's name.",
            reachable: "Whether its Scan was read.",
            scannedAt: "When it was scanned.",
            error: "Why it could not be read.",
          },
        },
      },
      window: {
        _: "The first and last day it covers, inclusive.",
        items: [DAY_DOC, DAY_DOC],
      },
      config: RESOLVED_CONFIG_DOCS,
      coverage: {
        _: "What each harness on each machine could tell; empty in pack mode.",
        item: COVERAGE_DOCS,
      },
      sheet: {
        _: "One sheet per harness, aggregated over machines.",
        item: {
          _: "What one harness loads, line by line.",
          entries: {
            harness: "The harness id.",
            sessions: "Its sessions in the window, over all machines.",
            fixedTokens: {
              ...TOKENS_DOCS,
              _: "Tokens a session starts with now: averaged over whole days, newest first, until they hold at least 20 measurements or all 7 recent days are included. When those days have no measurements, uses the whole window; absent when no session reported them.",
            },
            contextWindow:
              "The model's context window in tokens: the largest any machine's coverage for this harness reports; absent when none does.",
            lines: {
              _: "One line per piece of context.",
              item: LINE_DOCS,
            },
          },
        },
      },
      findings: {
        _: "What the rules found.",
        item: FINDING_DOCS,
      },
      skipped: {
        _: "Rules that did not run, per harness.",
        item: SKIPPED_DOCS,
      },
      usage: {
        ...USAGE_DOCS,
        _: "Sessions and tokens per project, summed over machines and filtered by harness and entrypoint as the sheets are, on every day the Scans hold or the last `config.usageWindow` days; absent when no machine reports them, and from a Report shared through loadsheet.dev.",
      },
    },
  };

  return {
    DAY_DOC,
    ID_DOC,
    REF_DOCS,
    CHARS_DOCS,
    COVERAGE_DOCS,
    USAGE_DOCS,
    REPORT_DOCS,
    ruleDocs,
    ruleEntryDocs,
  };
};

let cachedDocs: ReturnType<typeof buildDocs> | undefined;
const getDocs = () => (cachedDocs ??= buildDocs());

const buildScanSchemasInternal = () => {
  const parts = getReportParts();
  const { DAY_DOC, REF_DOCS, CHARS_DOCS, COVERAGE_DOCS, USAGE_DOCS } = getDocs();
  const count = (text: string) => describe(parts.count, text);
  const nonEmpty = (text: string) => describe(parts.nonEmpty, text);
  const strings = (text: string) => describe(parts.strings, text);
  const day = (text: string) => describe(parts.DaySchema, text);
  const inventoryPath = (text: string) => describe(parts.inventoryPath, text);
  const name = (text: string) => describe(parts.name, text);
  const id = (text: string) => describe(parts.IdSchema, text);

  const RefSchema = attachDocs(parts.RefSchema, {
    ...REF_DOCS,
    _: "Its kind and name.",
  }) as unknown as typeof parts.RefSchema;
  const CharsSchema = attachDocs(parts.CharsSchema, {
    ...CHARS_DOCS,
    _: "Its size in characters: listed is paid by every session that lists or loads it, body only by a session that invokes it.",
  }) as unknown as typeof parts.CharsSchema;
  const CoverageSchema = attachDocs(
    parts.CoverageSchema,
    COVERAGE_DOCS,
  ) as unknown as typeof parts.CoverageSchema;
  const UsageSchema = attachDocs(parts.UsageSchema, {
    ...USAGE_DOCS,
    _: "Sessions and tokens per project, on every day the machine has a record of, not only the window's; absent when no harness read reports them.",
  }) as unknown as typeof parts.UsageSchema;

  const MemoryStatsSchema = v.pipe(
    v.looseObject({
      folderDigest: v.optional(
        v.pipe(
          v.string(
            "Digest of the exact on-disk project folder name for resolving local fixes; absent for inventory-only folders.",
          ),
          v.regex(/^[a-f0-9]{64}$/),
        ),
      ),
      lines: v.nullable(count("Lines in the index; null when it exceeds the inventory read cap.")),
      bytes: count("The index's size in bytes."),
      files: count("Files in the memory folder, the index among them and `archive/` left out."),
      modified: v.optional(
        day(
          "The UTC day the index or a file beside it last changed; absent when the files carry no times.",
        ),
      ),
      stale: count(
        "Of those files, non-durable notes whose body names a pull request, a branch or a date, unchanged for over 30 days.",
      ),
    }),
    v.description(
      "An auto memory folder as counts, read on the machine: never a memory's text or file name.",
    ),
  );

  const DatedPromptSchema = v.pipe(
    v.looseObject({
      pressure: count(
        'Pressure language: MUST, NEVER, ALWAYS, CRITICAL or IMPORTANT in caps, `!!`, and boosters such as "be extra careful".',
      ),
      scaffolds: count(
        'Reasoning scaffolds: "think step by step", "show your reasoning", `<scratchpad>` tags, word caps.',
      ),
      fossils: count(
        "Fossils: retired model names, update suppressors, anti-formatting rules, delegation mandates, verification rituals, stated limits.",
      ),
    }),
    v.description(
      "Prompt patterns written for older models in a skill's or instruction file's text, outside code, as counts per group of the Claude Code prompt audit: never the text that matched.",
    ),
  );

  const ItemSchema = v.pipe(
    v.looseObject({
      id: id("Its id, `${kind}:${name}`."),
      ref: RefSchema,
      harnesses: strings("Ids of the harnesses that load it from this path."),
      scope: describe(parts.ScopeSchema, "Where it is installed."),
      pack: v.optional(
        name("Where it came from: a plugin name, `owner/repo`, or a fleetrc source."),
      ),
      managedBy: describe(parts.ManagedBySchema, "What installed it."),
      path: inventoryPath(
        "Its file or folder, relative to the home directory (`~/...`) or to the project.",
      ),
      reaches: v.optional(
        v.pipe(
          v.array(
            inventoryPath(
              "Its file or folder, relative to the home directory (`~/...`) or to the project.",
            ),
          ),
          v.description(
            "The paths of the other Items of this machine that removing this one would take or break, worked out on the machine's disk; absent when that is not known.",
          ),
        ),
      ),
      digest: v.pipe(
        v.string(),
        v.regex(/^[0-9a-f]{64}$/, "must be a lowercase hex sha256"),
        v.description(
          "The sha256 of its file content (or metadata for an oversized memory index), as lowercase hex.",
        ),
      ),
      chars: CharsSchema,
      modelInvocable: describe(v.boolean(), "Whether the model may invoke it on its own."),
      description: v.optional(
        describe(
          v.string(),
          "A skill's or subagent's description, the text the harness lists for it; absent for other kinds.",
        ),
      ),
      frontmatter: v.optional(
        describe(
          v.picklist(["lenient", "invalid"]),
          "A skill's or subagent's frontmatter that is not valid YAML: lenient when quoting its values that hold `: ` makes it parse, invalid when nothing does; absent when it is valid or missing.",
        ),
      ),
      memory: v.optional(
        describe(
          MemoryStatsSchema,
          "A memory index's size and its folder's, as counts; absent for other kinds.",
        ),
      ),
      dated: v.optional(
        describe(
          DatedPromptSchema,
          "A skill's or instruction file's prompt patterns written for older models, as counts; absent when none matched and for other kinds.",
        ),
      ),
      missingReferences: v.optional(
        count(
          "How many relative paths a skill's or instruction file's text names that are not there, outside code blocks; absent when none and for other kinds.",
        ),
      ),
    }),
    v.check(
      (item) => item.id === `${item.ref.kind}:${item.ref.name}`,
      "id must be ref.kind:ref.name",
    ),
    v.description(
      "One installed piece of context found on disk (or in a pack). The same id at two paths is two Items.",
    ),
  );

  const CellSchema = v.pipe(
    v.looseObject({
      day: day("The day the sessions started."),
      harness: nonEmpty("The harness id."),
      via: nonEmpty(
        "The entrypoint or originator that started the sessions, such as cli or an app's name.",
      ),
      item: id("The item's id."),
      sessions: count(
        "Sessions that listed it (skill, mcp, subagent) or loaded it (instructions).",
      ),
      bare: count("Of those sessions, how many listed it without its description."),
      chars: count("Characters it occupied, summed over those sessions."),
      byModel: count("Times the model invoked it."),
      byUser: count("Times the user invoked it."),
    }),
    v.check((cell) => cell.bare <= cell.sessions, "bare must not exceed sessions"),
    v.description(
      "Additive usage counters for one item, in one harness, on one day, through one entrypoint.",
    ),
  );

  const SessionCellSchema = v.pipe(
    v.looseObject({
      day: day("The day the sessions started."),
      harness: nonEmpty("The harness id."),
      via: nonEmpty("The entrypoint or originator that started the sessions."),
      sessions: count("Sessions started."),
      fixedTokens: count(
        "First-request input tokens, summed over the sessions that reported them.",
      ),
      measured: count("Sessions that reported their first-request input tokens."),
    }),
    v.check((cell) => cell.measured <= cell.sessions, "measured must not exceed sessions"),
    v.description(
      "Additive session totals for one harness, day and entrypoint: the denominator for every share.",
    ),
  );

  const scanSchema = v.pipe(
    v.looseObject({
      schema: describe(parts.version, "The schema version, 1."),
      tool: nonEmpty("The tool and version that wrote it, such as loadsheet@0.0.1."),
      machine: nonEmpty("The machine's name."),
      scannedAt: describe(parts.timestamp, "When it was scanned, as an ISO 8601 timestamp."),
      window: attachDocs(parts.windowSchema, {
        _: "The first and last day it covers, inclusive.",
        items: [DAY_DOC, DAY_DOC],
      }) as unknown as typeof parts.windowSchema,
      coverage: describe(v.array(CoverageSchema), "What each harness on this machine could tell."),
      rejectedSkills: v.optional(
        describe(
          v.array(
            v.looseObject({
              harness: nonEmpty("The harness id."),
              item: id("The skill's id, named by its folder."),
              path: inventoryPath("The skill folder."),
            }),
          ),
          "Skills rejected for invalid YAML, separate from the installed inventory.",
        ),
      ),
      items: describe(
        v.array(
          v.pipe(
            ItemSchema,
            v.check(
              (item) =>
                item.description === undefined ||
                item.ref.kind === "skill" ||
                item.ref.kind === "subagent",
              "only a skill or subagent carries a description",
            ),
            v.check(
              (item) => item.memory === undefined || item.ref.kind === "memory",
              "only a memory index carries memory counts",
            ),
          ),
        ),
        "Installed pieces of context.",
      ),
      sessions: describe(v.array(SessionCellSchema), "Session totals."),
      cells: describe(v.array(CellSchema), "Usage counters."),
      usage: v.optional(UsageSchema),
    }),
    v.description(
      "One machine's counters for a window: what is installed and how it was used, with no text but thread titles. Scans of the same machine merge by summing their counters; Scans of different machines stay separate, and a Report is built from the list.",
    ),
  );

  return { ItemSchema, CellSchema, SessionCellSchema, scanSchema };
};

const buildConfigSchemaInternal = () => {
  const parts = getReportParts();
  const { ID_DOC, ruleDocs, ruleEntryDocs } = getDocs();

  // Config objects reject keys they do not know, so a typo is reported instead of ignored.
  const strict = <E extends v.ObjectEntries>(entries: E) =>
    v.strictObject(entries, (issue) =>
      issue.expected === "never"
        ? `unknown key ${issue.received}`
        : `must be an object, got ${issue.received}`,
    );

  const configRule = <E extends v.ObjectEntries>(entries: E, doc: string) =>
    v.optional(describe(v.union([v.literal(false), v.partial(strict(entries))]), doc));

  const describedEntries = (rule: RuleId) => {
    const raw = parts.ruleEntries[rule];
    const docs = ruleEntryDocs[rule];
    const out: Record<string, AnySchema> = {};
    for (const [key, entry] of Object.entries(raw)) {
      const text = docs[key];
      out[key] = text === undefined ? entry : describe(entry, text);
    }
    return out;
  };

  // fromEntries loses the association between each rule id and its own settings.
  const configRules = Object.fromEntries(
    RULES.map((rule) => [rule, configRule(describedEntries(rule), ruleDocs[rule])]),
  ) as {
    [R in RuleId]: ReturnType<typeof configRule<(typeof parts.ruleEntries)[R]>>;
  };

  return v.pipe(
    strict({
      $schema: v.optional(describe(v.string(), "The JSON Schema this file follows.")),
      window: v.optional(describe(parts.positive, "Days of history to read, default 30.")),
      harnesses: v.optional(describe(parts.harnessIds, "Read only these harness ids.")),
      via: v.optional(
        v.pipe(
          strict({
            include: v.optional(
              describe(parts.entrypoints, "Read only sessions from these entrypoints."),
            ),
            exclude: v.optional(
              describe(parts.entrypoints, "Skip sessions from these entrypoints."),
            ),
          }),
          v.description("Filter sessions by entrypoint or originator."),
        ),
      ),
      ignore: v.optional(
        describe(v.array(describe(parts.IdSchema, ID_DOC)), "Item ids never reported."),
      ),
      rules: v.optional(
        v.pipe(
          strict(configRules),
          v.description("Per rule: false turns it off, an object overrides its thresholds."),
        ),
      ),
    }),
    v.description("User config file. Every field is optional."),
  );
};

// Compile-time checks that each schema's output is exactly its type. Loose objects add a
// `[key: string]: unknown` index signature to the output; Strip removes it (and only it) first.
type Strip<T> = T extends readonly unknown[]
  ? { [K in keyof T]: Strip<T[K]> }
  : T extends object
    ? { [K in keyof T as string extends K ? (unknown extends T[K] ? never : K) : K]: Strip<T[K]> }
    : T;
type Same<A, B> =
  (<G>() => G extends Strip<A> ? 1 : 2) extends <G>() => G extends Strip<B> ? 1 : 2 ? true : false;
type Assert<T extends true> = T;

type ScanSchemas = ReturnType<typeof buildScanSchemasInternal>;
type ConfigSchemaType = ReturnType<typeof buildConfigSchemaInternal>;

type SchemasMatchTypes = [
  Assert<Same<v.InferOutput<ScanSchemas["scanSchema"]>, Scan>>,
  Assert<Same<v.InferOutput<ScanSchemas["ItemSchema"]>, Item>>,
  Assert<Same<v.InferOutput<ScanSchemas["CellSchema"]>, Cell>>,
  Assert<Same<v.InferOutput<ScanSchemas["SessionCellSchema"]>, SessionCell>>,
  Assert<Same<v.InferOutput<ConfigSchemaType>, Config>>,
];
type _KeepSchemaAssertions = SchemasMatchTypes;

let cachedScan: v.GenericSchema<unknown, Scan> | undefined;
let cachedReport: v.GenericSchema<unknown, Report> | undefined;
let cachedConfig: v.GenericSchema<unknown, Config> | undefined;

export const getScanSchema = (): v.GenericSchema<unknown, Scan> =>
  (cachedScan ??= buildScanSchemasInternal().scanSchema);

const getDescribedReportSchema = (): v.GenericSchema<unknown, Report> =>
  (cachedReport ??= attachDocs(
    getReportParts().reportSchema,
    getDocs().REPORT_DOCS,
  ) as v.GenericSchema<unknown, Report>);

export const getConfigSchema = (): v.GenericSchema<unknown, Config> =>
  (cachedConfig ??= buildConfigSchemaInternal());

// The exported schemas carry only their output type. Their inferred valibot types would put
// ~100 KB of declarations in the package's d.ts; the assertions above check those types instead.
/** Validates a Scan with valibot; see parseScan. */
export const ScanSchema: v.GenericSchema<unknown, Scan> = /* @__PURE__ */ lazySchema(getScanSchema);
/** Validates a Report with valibot; see parseReport. */
export const ReportSchema: v.GenericSchema<unknown, Report> =
  /* @__PURE__ */ lazySchema(getDescribedReportSchema);
/** Validates a config file with valibot; see parseConfig. */
export const ConfigSchema: v.GenericSchema<unknown, Config> =
  /* @__PURE__ */ lazySchema(getConfigSchema);
