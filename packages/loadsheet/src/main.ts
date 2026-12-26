import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import type { StorePull, TallyPart } from "@loadsheet/core";
import type { RunResult } from "fleethosts";
import type { Files } from "@loadsheet/kit";
import type { Config, Report, Scan } from "@loadsheet/schema";
import { createProgress, type Progress } from "readerly";
import pkg from "../package.json" with { type: "json" };
import {
  ADAPTER_MODULES,
  answer,
  codeOf,
  exit,
  messageOf,
  PROGRESS,
  READER_OPTIONS,
  reader,
  SCAN_GZIP,
  SCAN_WORKER,
  warn,
  terminalStyle,
  TOOL,
  usageError,
} from "./common.ts";

/** For a run that shows no progress: a Scan sent over ssh, or a Report another command builds. */
const NO_PROGRESS: Progress = { update: () => {}, stop: () => {} };

const usageText = async () => {
  const [{ PROMPT_DOC }, { claudeCode, harnesses }, { RULES }] = await Promise.all([
    import("@loadsheet/core"),
    import("@loadsheet/harnesses"),
    import("@loadsheet/schema"),
  ]);
  const ids = harnesses.map((h) => h.id).join(", ");
  return `loadsheet ${pkg.version}
Reports which skills, instruction files and MCP servers cost your coding agents context without being used.

Usage: loadsheet [options]                     Scan this machine's sessions: how much of each
                                               harness's context is taken before you type, and
                                               what you can get back
       loadsheet <harness> [--all] [options]   The same for one harness, item by item
       loadsheet usage [options]               Sessions, compactions and tokens per project
                                               and org, and the settings behind them
       loadsheet usage query [<id>] [options]  Answer a question from the scan cache, such as
                                               spend-share; \`loadsheet usage query --help\`
       loadsheet usage thread <match> [options] One thread's cost, tokens, subagents and
                                               tools, by id, id prefix or title
       loadsheet usage audit [options]         Run every named query, each with its join coverage
       loadsheet <dir | GitHub URL> [options]  Weigh a skill pack, with no usage data
       loadsheet build [--out <dir>] [options] Write the report as a web page to <dir>
                                               (default ./loadsheet-report)
       loadsheet --ui [--port <n>] [options]   Serve the report as a web page on 127.0.0.1
       loadsheet wrapped [--port <n>] [options]
                                               Serve it open at Wrapped: your last days with
                                               your agents, as a story

  <harness>           A harness id, or the part before its dash, such as claude for claude-code.
  <dir | GitHub URL>  A URL is https://github.com/<owner>/<repo>[/tree/<ref>[/<folder>]].
                      A pack in a folder named fleet, build, usage, wrapped or a harness is ./<folder>.

Options:
  --fleet[=<hosts>]     Also ask every other machine of this machine's fleet for its Scan, over
                        ssh, and report them all in one Report. <hosts>, comma-separated hosts
                        and tag:<name> entries, as in --fleet vps,tag:servers, names the fleet.
                        Use --fleet=<host> for a single host named like a harness or usage.
  --scan                Print this machine's Scan as JSON: what each machine of a fleet sends.
                        It holds every session in --days: --harness, --ignore, --via,
                        --exclude-via and --rule shape a Report
  --timeout <seconds>   With --fleet, how long to wait for each machine (default 300)
  --config <path>       Config file (default $XDG_CONFIG_HOME/loadsheet/config.json,
                        else ~/.config/loadsheet/config.json)
  --days <n>            Days of history to read (default 30). Usage keeps every day the
                        machine has a record of; with usage, only the last <n>
  --harness <id>        Report only this harness, repeatable (${ids}); a pack is weighed
                        for one (default ${claudeCode.id})
  --ignore <id>         Leave an item out of the findings, repeatable, as kind:name
  --via <name>          Read only sessions started from this entrypoint, repeatable
  --exclude-via <name>  Skip sessions started from this entrypoint, repeatable
  --rule <id>=off|on    Turn a rule off or on, repeatable
  --rule <id>.<option>=<n>
                        Set a rule's threshold, repeatable
  --no-open             Do not open the report's web page in your browser
  --no-cache            Read every transcript in full and write no cache
  --github              Ask GitHub, through the GitHub CLI (gh), for the state and commits of
                        the pull requests the host's agents opened here, and keep its answers in
                        loadsheet's cache folder: the PR counts of \`loadsheet usage\` then
                        have up-to-date states, follow-up commits and one-shot merges
  --all                 With <harness>, list every skill, not only the heaviest
  --full                Print every finding and fix in full, as text; lift the usage output budget
  --json                Print the Report as JSON: what your agent reads to apply fixes
  -v, --version         Print the version
  -h, --help            Print this help

Flags override the config file; --ignore adds to its list, the others replace it.
Rules: ${RULES.join(", ")}.

With --fleet: loadsheet asks each machine of the fleet over ssh for its Scan, counters, names and
skill descriptions, by running \`npx -y loadsheet@${pkg.version} --scan --days <n>\` there, and
reports every machine in one Report. The fleet is the hosts after --fleet, else the one fleetrc's
last sync saw ($XDG_STATE_HOME/fleetrc/hosts.json, else ~/.local/state/fleetrc/hosts.json). With
neither, run \`npx fleetrc sync\` once or pass --fleet a,b. LOADSHEET_FLEET_COMMAND, split on spaces, replaces
\`npx -y loadsheet@${pkg.version}\`, to run another build there, such as one not yet on npm.

loadsheet changes none of your files. To have your agent apply the fixes you accept,
paste it the prompt in ${PROMPT_DOC}
`;
};

const fail: (message: string) => never = usageError("loadsheet");

const hasFleetFlag = (words: readonly string[]) => {
  for (const word of words) {
    if (word === "--") return false;
    if (word === "--fleet" || word.startsWith("--fleet=")) return true;
  }
  return false;
};

/**
 * The hosts `--fleet` names, taken out of `words`: parseArgs has no option with an optional value.
 * A list follows `=`, or is the next word when that is no option, view or harness. Two lists join.
 */
const takeFleetList = async (words: readonly string[]) => {
  const rest = [...words];
  if (!hasFleetFlag(rest)) return { words: rest, list: undefined };
  const [{ fleetEntryProblem }, { harnesses }] = await Promise.all([
    import("fleethosts"),
    import("@loadsheet/harnesses"),
  ]);
  /** Words after `--fleet` that are a view or a harness, not hosts. */
  const notHosts = new Set([
    "usage",
    ...harnesses.flatMap((harness) => [harness.id, harness.id.split("-")[0]!]),
  ]);
  let list: string[] | undefined;
  for (let index = 0; index < rest.length && rest[index] !== "--"; index += 1) {
    const word = rest[index]!;
    let named: string | undefined;
    if (word.startsWith("--fleet=")) {
      named = word.slice("--fleet=".length);
      rest[index] = "--fleet";
    } else if (word === "--fleet") {
      const next = rest[index + 1];
      if (next === undefined || next === "--" || next.startsWith("-") || notHosts.has(next))
        continue;
      named = next;
      rest.splice(index + 1, 1);
    } else continue;
    const entries = named.split(",").map((entry) => entry.trim());
    if (entries.some((entry) => entry === ""))
      fail(`--fleet takes comma-separated hosts, got "${named}"`);
    const problems = entries.flatMap((entry) => fleetEntryProblem(entry) ?? []);
    if (problems.length > 0) fail(`--fleet: ${problems.join("; ")}`);
    list = [...new Set([...(list ?? []), ...entries])];
  }
  return { words: rest, list };
};
const defaultConfigPath = () => {
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  return join(
    xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".config"),
    "loadsheet",
    "config.json",
  );
};

const RULE_TOGGLE = /^([a-z][a-z-]*)=(off|on)$/u;
const RULE_OPTION = /^([a-z][a-z-]*)\.([A-Za-z]+)=(.+)$/u;

const parseMainArgs = async (rawArgv: readonly string[]) => {
  const fleetList = await takeFleetList(rawArgv);
  const fleetHosts = fleetList.list?.join(",");
  const fleetFlag =
    fleetHosts === undefined
      ? undefined
      : fleetHosts.includes("[")
        ? `"--fleet=${fleetHosts}"`
        : `--fleet=${fleetHosts}`;

  let args;
  try {
    args = parseArgs({
      args: fleetList.words,
      allowPositionals: true,
      options: {
        config: { type: "string" },
        days: { type: "string" },
        harness: { type: "string", multiple: true },
        ignore: { type: "string", multiple: true },
        via: { type: "string", multiple: true },
        "exclude-via": { type: "string", multiple: true },
        rule: { type: "string", multiple: true },
        "no-cache": { type: "boolean" },
        "no-open": { type: "boolean" },
        github: { type: "boolean" },
        json: { type: "boolean" },
        ...READER_OPTIONS,
        all: { type: "boolean" },
        full: { type: "boolean" },
        fleet: { type: "boolean" },
        scan: { type: "boolean" },
        timeout: { type: "string" },
        version: { type: "boolean", short: "v" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (error) {
    fail(messageOf(error));
  }
  const { values, positionals } = args;
  const argv = fleetList.words;
  /** `loadsheet usage`: the word before any `--`, after which a word is a pack. */
  const usageView =
    positionals[0] === "usage" &&
    (argv.includes("--") ? argv.slice(0, argv.indexOf("--")) : argv).includes("usage");
  if (usageView) {
    if (positionals.length > 1) fail("loadsheet usage takes no pack or harness; use --harness");
    if (values.all) fail("--all is not for loadsheet usage");
    positionals.length = 0;
  }

  return { values, positionals, usageView, fleetList, fleetFlag };
};

type MainValues = Awaited<ReturnType<typeof parseMainArgs>>["values"];

/** The config file, or none when the default file is missing. */
const readConfigFile = async (
  configPath: string | undefined,
  parseConfig: typeof import("@loadsheet/schema").parseConfig,
): Promise<Config> => {
  const path = configPath ?? defaultConfigPath();
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    const missing = codeOf(error) === "ENOENT";
    if (missing && configPath === undefined) return {};
    exit(`Cannot read config ${path}: ${missing ? "no such file" : messageOf(error)}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    exit(`Config ${path} is not JSON: ${messageOf(error)}`);
  }
  try {
    return parseConfig(json);
  } catch (error) {
    exit(`Config ${path}: ${messageOf(error)}`);
  }
};

/** The config file with the flags laid over it. */
const withFlags = (
  file: Config,
  values: MainValues,
  parseConfig: typeof import("@loadsheet/schema").parseConfig,
): Config => {
  const config: Config = structuredClone(file);
  if (values.days !== undefined) {
    const days = Number(values.days);
    if (!/^\d+$/u.test(values.days) || days < 1)
      fail(`--days takes a whole number of 1 or more, got ${values.days}`);
    config.window = days;
  }
  if (values.harness) config.harnesses = values.harness;
  if (values.ignore) config.ignore = [...(config.ignore ?? []), ...values.ignore];
  if (values.via) config.via = { ...config.via, include: values.via };
  if (values["exclude-via"]) config.via = { ...config.via, exclude: values["exclude-via"] };
  const rules: Record<string, false | Record<string, number>> = { ...config.rules };
  for (const flag of values.rule ?? []) {
    const toggle = RULE_TOGGLE.exec(flag);
    const option = RULE_OPTION.exec(flag);
    if (toggle) {
      const [, id, state] = toggle;
      rules[id!] = state === "off" ? false : rules[id!] || {};
    } else if (option) {
      const [, id, key, raw] = option;
      const value = Number(raw);
      if (raw!.trim() === "" || Number.isNaN(value)) fail(`--rule ${flag}: ${raw} is not a number`);
      rules[id!] = { ...rules[id!], [key!]: value };
    } else {
      fail(`--rule takes <id>=off, <id>=on or <id>.<option>=<number>, got ${flag}`);
    }
  }
  try {
    // parseConfig checks the ids and options the flags named.
    return parseConfig(Object.keys(rules).length ? { ...config, rules } : config);
  } catch (error) {
    fail(messageOf(error).replace(/^Invalid config/u, "Invalid flags"));
  }
};

/**
 * The Report for `--json`, for an agent whose tool cuts long output or reads it back by line: findings come
 * first and usage last, and each object of a list starts a line. The pattern matches no string's text,
 * where a quote is either escaped or the string's end, so no word follows it.
 */
const reportJson = (report: Report): string => {
  const { schema, skipped, findings, ...rest } = report;
  return JSON.stringify({ schema, skipped, findings, ...rest }).replace(/\},\{(?="\w)/gu, "},\n{");
};

/**
 * Prints the Report. The text a person reads also writes the web page to loadsheet's cache and ends
 * with a box that links to it, opened at the view the text showed; --json and --full stay as they
 * are for agents and scripts. A person at a terminal gets the page opened in their browser.
 */
const print = async (
  report: Report,
  context: {
    values: MainValues;
    usageView: boolean;
    breakdown: string | undefined;
    fleetFlag: string | undefined;
  },
) => {
  const { values, usageView, breakdown, fleetFlag } = context;
  if (reader.profile.format === "json") {
    process.exitCode = answer(`${reportJson(report)}\n`);
    return;
  }
  const { renderSummary, renderText, renderUsage } = await import("@loadsheet/core");
  const style = terminalStyle();
  let page: string | undefined;
  let pageModule: typeof import("./page.ts") | undefined;
  if (!values.full && !values["no-cache"]) {
    pageModule = await import("./page.ts");
    const route = usageView
      ? "/report/usage"
      : breakdown === undefined
        ? undefined
        : `/report?h=${encodeURIComponent(breakdown)}`;
    try {
      page = await pageModule.writePage(report, route);
    } catch {
      warn("Cannot write the report's web page.");
    }
  }
  const text = usageView
    ? renderUsage(report, { style, fleetFlag })
    : report.mode === "pack" || values.full
      ? renderText(report)
      : renderSummary(report, {
          style,
          fleetFlag,
          harness: breakdown,
          all: values.all,
          pagePath: page === undefined ? undefined : pageModule!.tildify(page),
        });
  // A link only on a terminal: piped text never holds the file's URL, and with it the home path.
  const box =
    page === undefined
      ? ""
      : `\n${pageModule!.pageBox(page, style ?? ((_, text) => text), reader.profile.detection.stdout.isTTY)}`;
  process.exitCode = answer(text + box);
  if (
    page !== undefined &&
    !values.json &&
    pageModule!.shouldOpen({
      reader: reader.profile.detection.reader,
      format: reader.profile.format,
      env: process.env,
      noOpen: values["no-open"],
    })
  )
    pageModule!.openPage(page);
};

/**
 * The Scan of each other machine in the fleet, or undefined when it has none. The fleet is the
 * hosts --fleet names, else the one fleetrc's hosts.json keeps. With neither, or a fleet that does
 * not resolve, stderr says why and this machine is reported alone.
 */
const askFleet = async (options: {
  fleetHosts: readonly string[] | undefined;
  config: ReturnType<typeof import("@loadsheet/schema").resolveConfig>;
  noCache: boolean;
  timeoutMs: number;
  warn: (message: string) => void;
}): Promise<RunResult[] | undefined> => {
  const { recordedHosts, resolveHosts, runOnHosts, standardPlaces } = await import("fleethosts");
  const { fleetHosts, config, noCache, timeoutMs, warn: emitWarn } = options;
  const custom = process.env.LOADSHEET_FLEET_COMMAND?.trim().split(/\s+/u).filter(Boolean);
  const [program, ...args] = custom?.length ? custom : ["npx", "-y", TOOL];
  const argv: [string, ...string[]] = [
    "env",
    `${SCAN_GZIP}=1`,
    program!,
    ...args,
    // A bounded `loadsheet usage` bounds each host's usage too, so the hosts vouch for a skill call
    // with listings from the same days as this machine.
    ...(config.usageWindow === undefined ? [] : ["usage"]),
    "--scan",
    "--days",
    String(config.window),
    ...(noCache ? ["--no-cache"] : []),
  ];
  try {
    const places = standardPlaces("fleetrc");
    // An empty entry names no host: ssh could not try it, and a Report has no name to list it under.
    const hosts = (fleetHosts ?? recordedHosts(places))?.filter((entry) => entry.trim() !== "");
    if (hosts === undefined) {
      emitWarn(
        "No fleet to ask, so only this machine is read: run `npx fleetrc sync` once, or pass --fleet a,b",
      );
      return undefined;
    }
    const results =
      hosts.length === 0
        ? undefined
        : await runOnHosts(
            places,
            async (remoteCommand) =>
              (await resolveHosts(places, hosts, { remoteCommand, timeoutMs })).targets,
            argv,
            timeoutMs,
            { here: "leave out" },
          );
    // A fleet whose every host is this machine is no fleet.
    return results?.length ? results : undefined;
  } catch (error) {
    emitWarn(`Cannot find the fleet's hosts, so only this machine is read: ${messageOf(error)}`);
    return undefined;
  }
};

type RunOutcome =
  | { kind: "scan"; scan: Scan }
  | {
      kind: "report";
      report: Report;
      values: MainValues;
      usageView: boolean;
      breakdown: string | undefined;
      fleetFlag: string | undefined;
    };

const execute = async (
  rawArgv: readonly string[],
  options: {
    log: (message: string) => void;
    warn: (message: string) => void;
    showProgress: boolean;
  },
): Promise<RunOutcome> => {
  const { values, positionals, usageView, fleetList, fleetFlag } = await parseMainArgs(rawArgv);

  if (values.version) {
    process.stdout.write(`${pkg.version}\n`);
    process.exit(0);
  }
  if (values.help) {
    process.stdout.write(await usageText());
    process.exit(0);
  }
  if (positionals.length > 1) fail(`Expected at most one pack, got ${positionals.length}`);

  const [
    { claudeCode, findHarness, harnesses, sessionDrivers, sessionStores },
    { parseConfig, resolveConfig },
  ] = await Promise.all([import("@loadsheet/harnesses"), import("@loadsheet/schema")]);

  /** The harness `loadsheet <harness>` breaks down: its id, or the part before its dash. */
  const breakdown = harnesses.find(
    (harness) => harness.id === positionals[0] || harness.id.split("-")[0] === positionals[0],
  )?.id;
  if (breakdown !== undefined) {
    if (values.harness) fail(`Name the harness once: loadsheet ${breakdown} reads only it`);
    values.harness = [breakdown];
    positionals.length = 0;
  }
  if (values.all && breakdown === undefined)
    fail(`--all lists every skill of one harness, such as loadsheet ${claudeCode.id} --all`);
  if (values.fleet && values.scan) fail("--scan prints this machine's Scan; it takes no --fleet");
  for (const flag of ["fleet", "scan", "timeout", "github"] as const)
    if (positionals.length > 0 && values[flag] !== undefined)
      fail(`--${flag} is for this machine and its fleet, not a pack`);
  if (values.timeout !== undefined && !values.fleet) fail("--timeout is for --fleet");
  const timeoutMs = values.timeout === undefined ? 300_000 : Number(values.timeout) * 1000;
  if (!/^\d+$/u.test(values.timeout ?? "300") || timeoutMs < 1000 || timeoutMs > 86_400_000)
    fail(`--timeout takes a whole number of seconds from 1 to 86400, got ${values.timeout}`);

  const config = resolveConfig(
    withFlags(await readConfigFile(values.config, parseConfig), values, parseConfig),
  );
  // Usage history holds every day the machine has a record of, unless `loadsheet usage --days` bounds it.
  if (usageView && values.days !== undefined) config.usageWindow = config.window;

  const [target] = positionals;
  if (target === undefined) {
    for (const id of config.harnesses ?? []) {
      if (!findHarness(id)) fail(`Unknown harness ${id}`);
    }
    const fleet = values.fleet
      ? askFleet({
          fleetHosts: fleetList.list,
          config,
          noCache: values["no-cache"] === true,
          timeoutMs,
          warn: options.warn,
        })
      : undefined;
    if (values.github) {
      const { githubRefresh, GITHUB_PROGRESS } = await import("./github.ts");
      // `reader.progress` counts files; this is its own gate with the unit named.
      const shown =
        options.showProgress &&
        reader.profile.format === "text" &&
        reader.profile.verbosity !== "quiet";
      await githubRefresh(
        { home: homedir(), env: process.env },
        (text) => process.stderr.write(text),
        () => (shown ? createProgress(GITHUB_PROGRESS, { unit: "pull requests" }) : NO_PROGRESS),
      );
    }
    const [{ buildReport, withRuleUsage }, { scanMachine }] = await Promise.all([
      import("@loadsheet/core"),
      import("@loadsheet/kit/node"),
    ]);
    let scan;
    let parts: TallyPart[] = [];
    let pulls: { pulls: readonly StorePull[] } = { pulls: [] };
    // A fleet host's --scan runs over ssh, where no one reads stderr.
    const progress = !options.showProgress || values.scan ? NO_PROGRESS : reader.progress(PROGRESS);
    try {
      // Every harness is read, whatever --harness says: whether a path is safe to remove depends on
      // every harness that loads it. The Report keeps only the wanted harnesses' sheets.
      scan = await scanMachine({
        harnesses,
        stores: sessionStores,
        drivers: sessionDrivers,
        days: config.window,
        ...(config.usageWindow === undefined ? {} : { usageDays: config.usageWindow }),
        tool: TOOL,
        adapterModules: ADAPTER_MODULES,
        onProgress: (read) => progress.update(read),
        worker: SCAN_WORKER,
        storeWorker: SCAN_WORKER,
        ...(values["no-cache"] ? { cacheDir: false as const } : {}),
        onTallies: (read, stored) => {
          parts = read.map(({ harness, items, tally }) => ({ harness, items, tally }));
          pulls = stored;
        },
      });
      // What the rules over the named queries judge, from the same Tallies, for this machine and for
      // a fleet host's --scan alike.
      scan = withRuleUsage(scan, parts, pulls);
    } catch (error) {
      progress.stop();
      exit(`Cannot scan this machine: ${messageOf(error)}`, 1);
    }
    progress.stop();
    if (values.scan) return { kind: "scan", scan };
    const results = await fleet;
    const { scans, machines } = results
      ? (await import("./fleet.ts")).fleetScans(scan, results)
      : { scans: [scan], machines: [] };
    if (results) {
      const total = scans.length + machines.length;
      options.log(
        `Read ${scans.length} of ${total} machines${scans.length === 1 ? "; no other machine could be read" : ""}`,
      );
    }
    // Findings never change the exit code, and neither does a machine that could not be read.
    return {
      kind: "report",
      report: buildReport({ scans, machines, config, now: new Date(), tool: TOOL }),
      values,
      usageView,
      breakdown,
      fleetFlag,
    };
  }

  if ((values.harness?.length ?? 0) > 1) fail("A pack is weighed for one harness");
  const harnessId = values.harness?.[0] ?? claudeCode.id;
  const harness = findHarness(harnessId);
  if (!harness) fail(`Unknown harness ${harnessId}`);

  const [{ packReport }, { dirFiles, githubFiles, githubUrl }] = await Promise.all([
    import("@loadsheet/core"),
    import("@loadsheet/kit/node"),
  ]);
  const isUrl = /^[a-z][a-z\d+.-]*:\/\//iu.test(target);
  let files: Files;
  try {
    files = isUrl ? await githubFiles(target) : await dirFiles(target);
  } catch (error) {
    const reason = codeOf(error) === "ENOENT" ? "no such directory" : messageOf(error);
    fail(`Cannot read ${target}: ${reason}`);
  }

  return {
    kind: "report",
    report: packReport({
      items: await harness.inventory(files),
      harness,
      source: isUrl ? githubUrl(target) : basename(resolve(target)),
      config,
      now: new Date(),
      tool: TOOL,
    }),
    values,
    usageView,
    breakdown,
    fleetFlag,
  };
};

/** Builds the Report in-process for commands such as `build`, `--ui` and `wrapped`. */
export async function createReport(
  argv: readonly string[],
  options: { log: (message: string) => void; warn: (message: string) => void },
): Promise<Report> {
  const outcome = await execute(argv, { ...options, showProgress: false });
  if (outcome.kind === "scan") fail("--scan prints a Scan, not a Report to show");
  return outcome.report;
}

/** Runs the default CLI command, printing the Scan or Report. */
export async function run(argv: readonly string[]): Promise<void> {
  const outcome = await execute(argv, {
    log: (message) => reader.log(message),
    warn,
    showProgress: true,
  });
  if (outcome.kind === "scan") {
    const json = JSON.stringify(outcome.scan);
    const wire = process.env[SCAN_GZIP] === "1" ? gzipSync(json).toString("base64") : json;
    process.stdout.write(`${wire}\n`);
    return;
  }
  await print(outcome.report, outcome);
}
