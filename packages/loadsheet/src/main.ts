import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import type { StorePull, TallyPart } from "@loadsheet/core";
import type { RunResult } from "fleethosts";
import type { Files } from "@loadsheet/kit";
import type { Config, Report, Scan } from "@loadsheet/schema";
import type { Progress } from "readerly";
import pkg from "../package.json" with { type: "json" };
import { formatUsage } from "./help.ts";
import type { WrittenPage } from "./page.ts";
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

declare const __LOADSHEET_HELP__: string | undefined;

const usageText = async () => {
  if (typeof __LOADSHEET_HELP__ === "string") return __LOADSHEET_HELP__;
  const [{ PROMPT_DOC }, { claudeCode, harnesses }, { RULES }] = await Promise.all([
    import("@loadsheet/core/text"),
    import("@loadsheet/harnesses"),
    import("@loadsheet/schema/helpers"),
  ]);
  return formatUsage({
    version: pkg.version,
    harnessIds: harnesses.map((h) => h.id).join(", "),
    defaultHarness: claudeCode.id,
    rules: RULES.join(", "),
    promptDoc: PROMPT_DOC,
  });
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
    fail(messageOf(error).replace(/\. To specify a positional argument[\s\S]*$/u, ""));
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

type ConfigRead = { ok: true; text: string } | { ok: false; error: unknown };

const loadConfigText = (configPath: string | undefined): Promise<ConfigRead> =>
  readFile(configPath ?? defaultConfigPath(), "utf8").then(
    (text) => ({ ok: true, text }),
    (error) => ({ ok: false, error }),
  );

/** The config file, or none when the default file is missing. */
const parseConfigRead = (
  configPath: string | undefined,
  result: ConfigRead,
  parseConfig: typeof import("@loadsheet/schema").parseConfig,
): Config => {
  const path = configPath ?? defaultConfigPath();
  if (!result.ok) {
    const missing = codeOf(result.error) === "ENOENT";
    if (missing && configPath === undefined) return {};
    exit(`Cannot read config ${path}: ${missing ? "no such file" : messageOf(result.error)}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(result.text);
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

const JSON_FLUSH_CHARS = 256 * 1024;

const writeStdout = (chunk: string): Promise<void> =>
  process.stdout.write(chunk)
    ? Promise.resolve()
    : new Promise((resolveWrite, rejectWrite) => {
        const onDrain = () => {
          process.stdout.off("error", onError);
          resolveWrite();
        };
        const onError = (error: Error) => {
          process.stdout.off("drain", onDrain);
          rejectWrite(error);
        };
        process.stdout.once("drain", onDrain);
        process.stdout.once("error", onError);
      });

/**
 * Streams the Report for `--json`, for an agent whose tool cuts long output or reads it back by
 * line: findings come first and usage last, and each object of a list starts a line.
 * @internal
 */
export const writeReportJson = async (
  report: Report,
  write: (chunk: string) => void | Promise<void>,
): Promise<void> => {
  const { streamReportJson } = await import("./page.ts");
  const { schema, skipped, findings, ...rest } = report;
  let pending = "";
  const flush = async () => {
    if (!pending) return;
    const chunk = pending;
    pending = "";
    await write(chunk);
  };
  await streamReportJson(
    { schema, skipped, findings, ...rest },
    async (chunk) => {
      if (pending.length + chunk.length >= JSON_FLUSH_CHARS) {
        await flush();
        if (chunk.length >= JSON_FLUSH_CHARS) {
          await write(chunk);
          return;
        }
      }
      pending += chunk;
    },
    { newlineObjects: true },
  );
  pending += "\n";
  await flush();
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
    if (reader.profile.verbosity === "verbose") {
      let text = "";
      await writeReportJson(report, (chunk) => {
        text += chunk;
      });
      process.exitCode = answer(text);
    } else {
      await writeReportJson(report, writeStdout);
      process.exitCode = reader.end();
    }
    return;
  }
  const style = terminalStyle();
  const textOnly = !usageView && (report.mode === "pack" || values.full);
  const renderPromise = textOnly
    ? import("@loadsheet/core/text").then(({ renderText }) => ({ renderText }))
    : import("@loadsheet/core").then(({ renderSummary, renderUsage }) => ({
        renderSummary,
        renderUsage,
      }));
  let page: WrittenPage | undefined;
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
  const renderers = await renderPromise;
  const customConfig = values.config !== undefined;
  const text =
    "renderText" in renderers
      ? renderers.renderText(report, { fleetFlag, customConfig })
      : usageView
        ? renderers.renderUsage(report, { style, fleetFlag })
        : renderers.renderSummary(report, {
            style,
            fleetFlag,
            customConfig,
            harness: breakdown,
            all: values.all,
            pagePath: page === undefined ? undefined : pageModule!.tildify(page.file),
          });
  // A link only on a terminal: piped text never holds the file's URL, and with it the home path.
  const box =
    page === undefined
      ? ""
      : `\n${pageModule!.pageBox(page.file, style ?? ((_, text) => text), reader.profile.detection.stdout.isTTY)}`;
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
    pageModule!.openPage(page.file);
  await page?.pruned;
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

const PACK_URL = /^[a-z][a-z\d+.-]*:\/\//iu;
const isDefinitelyPack = (target: string): boolean =>
  PACK_URL.test(target) ||
  target === "." ||
  target === ".." ||
  target.includes("/") ||
  target.includes("\\");

const resolveConfigFromRead = async (values: MainValues, file: ConfigRead) => {
  if (
    values.config === undefined &&
    !file.ok &&
    codeOf(file.error) === "ENOENT" &&
    values.days === undefined &&
    !values.harness &&
    !values.ignore &&
    !values.via &&
    !values["exclude-via"] &&
    !values.rule
  )
    return (await import("@loadsheet/schema/defaults")).defaultConfig;

  const { parseConfig, resolveConfig } = await import("@loadsheet/schema");
  return resolveConfig(
    withFlags(parseConfigRead(values.config, file, parseConfig), values, parseConfig),
  );
};

const packConfig = async (values: MainValues) =>
  resolveConfigFromRead(values, await loadConfigText(values.config));

type PackReader =
  | { local: true; dirFiles: typeof import("@loadsheet/kit/files").dirFiles }
  | {
      local: false;
      githubFiles: typeof import("@loadsheet/kit/github").githubFiles;
      githubUrl: typeof import("@loadsheet/kit/github").githubUrl;
    };

const weighPack = async ({
  target,
  harness,
  config,
  packReport,
  packReader,
  values,
  usageView,
  fleetFlag,
}: {
  target: string;
  harness: { id: string; inventory: (files: Files) => Promise<import("@loadsheet/schema").Item[]> };
  config: ReturnType<typeof import("@loadsheet/schema").resolveConfig>;
  packReport: typeof import("@loadsheet/core/pack").packReport;
  packReader: PackReader;
  values: MainValues;
  usageView: boolean;
  fleetFlag: string | undefined;
}): Promise<RunOutcome> => {
  let files: Files;
  try {
    files = packReader.local
      ? await packReader.dirFiles(target)
      : await packReader.githubFiles(target);
  } catch (error) {
    const reason = codeOf(error) === "ENOENT" ? "no such directory" : messageOf(error);
    fail(`Cannot read ${target}: ${reason}`);
  }
  return {
    kind: "report",
    report: packReport({
      items: await harness.inventory(files),
      harness,
      source: packReader.local ? basename(resolve(target)) : packReader.githubUrl(target),
      config,
      now: new Date(),
      tool: TOOL,
    }),
    values,
    usageView,
    breakdown: undefined,
    fleetFlag,
  };
};

const execute = async (
  rawArgv: readonly string[],
  options: {
    log: (message: string) => void;
    warn: (message: string) => void;
    showProgress: boolean;
    installed?: Set<string>;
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

  const [firstTarget] = positionals;
  if (
    firstTarget !== undefined &&
    isDefinitelyPack(firstTarget) &&
    (values.harness === undefined ||
      (values.harness.length === 1 && values.harness[0] === "claude-code"))
  ) {
    if (values.all)
      fail("--all lists every skill of one harness, such as loadsheet claude-code --all");
    if (values.fleet && values.scan) fail("--scan prints this machine's Scan; it takes no --fleet");
    for (const flag of ["fleet", "scan", "timeout", "github"] as const)
      if (values[flag] !== undefined)
        fail(`--${flag} is for this machine and its fleet, not a pack`);
    const [{ claudeCode }, { packReport }, packReader, config] = await Promise.all([
      import("@loadsheet/harnesses/pack"),
      import("@loadsheet/core/pack"),
      PACK_URL.test(firstTarget)
        ? import("@loadsheet/kit/github").then(({ githubFiles, githubUrl }): PackReader => ({
            local: false,
            githubFiles,
            githubUrl,
          }))
        : import("@loadsheet/kit/files").then(({ dirFiles }): PackReader => ({
            local: true,
            dirFiles,
          })),
      packConfig(values),
    ]);
    return weighPack({
      target: firstTarget,
      harness: claudeCode,
      config,
      packReport,
      packReader,
      values,
      usageView,
      fleetFlag,
    });
  }

  const [
    { claudeCode, findHarness, harnesses, sessionDrivers, sessionStores },
    { buildReport, withRuleUsage },
    kit,
    configRead,
  ] = await Promise.all([
    import("@loadsheet/harnesses"),
    import("@loadsheet/core/report"),
    import("@loadsheet/kit/node"),
    loadConfigText(values.config),
  ]);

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

  const config = await resolveConfigFromRead(values, configRead);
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
      const [{ githubRefresh, GITHUB_PROGRESS }, { createProgress }] = await Promise.all([
        import("./github.ts"),
        import("readerly"),
      ]);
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
    let scan;
    // A fleet host's --scan runs over ssh, where no one reads stderr.
    const progress = !options.showProgress || values.scan ? NO_PROGRESS : reader.progress(PROGRESS);
    try {
      let parts: TallyPart[] = [];
      let pulls: { pulls: readonly StorePull[] } = { pulls: [] };
      // Every harness is read, whatever --harness says: whether a path is safe to remove depends on
      // every harness that loads it. The Report keeps only the wanted harnesses' sheets.
      scan = await kit.scanMachine({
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
        queries: "rules",
        onTallies: (read, stored) => {
          parts = read.map(({ harness, items, tally }) => ({ harness, items, tally }));
          pulls = stored;
        },
      });
      // What the rules over the named queries judge, from the same Tallies, for this machine and for
      // a fleet host's --scan alike.
      scan = withRuleUsage(scan, parts, pulls);
      parts = [];
      pulls = { pulls: [] };
    } catch (error) {
      progress.stop();
      exit(`Cannot scan this machine: ${messageOf(error)}`, 1);
    }
    progress.stop();
    if (values.scan) return { kind: "scan", scan };
    const results = await fleet;
    const { scans, machines } = results
      ? await (await import("./fleet.ts")).fleetScans(scan, results)
      : { scans: [scan], machines: [] };
    if (results) {
      if (options.installed) {
        for (const item of scan.items) {
          if (item.ref.kind === "skill") options.installed.add(item.path);
        }
      }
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

  const { packReport } = await import("@loadsheet/core/pack");
  const packReader: PackReader = PACK_URL.test(target)
    ? { local: false, githubFiles: kit.githubFiles, githubUrl: kit.githubUrl }
    : { local: true, dirFiles: kit.dirFiles };

  return weighPack({
    target,
    harness,
    config,
    packReport,
    packReader,
    values,
    usageView,
    fleetFlag,
  });
};

/** Builds the Report in-process for commands such as `build`, `--ui` and `wrapped`. */
export async function createReport(
  argv: readonly string[],
  options: {
    log: (message: string) => void;
    warn: (message: string) => void;
    installed?: Set<string>;
  },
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
    const wire =
      process.env[SCAN_GZIP] === "1" ? gzipSync(json, { level: 3 }).toString("base64") : json;
    process.stdout.write(`${wire}\n`);
    return;
  }
  await print(outcome.report, outcome);
}
