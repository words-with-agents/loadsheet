export interface UsageMeta {
  version: string;
  harnessIds: string;
  defaultHarness: string;
  rules: string;
  promptDoc: string;
}

const wrapText = (text: string, indent = "", width = 80): string => {
  const out: string[] = [];
  let rest = text;
  while (rest.length > width) {
    const start = out.length === 0 ? 0 : indent.length;
    let cut = rest.lastIndexOf(" ", width);
    if (cut <= start) {
      cut = rest.indexOf(" ", width);
      if (cut < 0) break;
    }
    out.push(rest.slice(0, cut).trimEnd());
    rest = `${indent}${rest.slice(cut).trimStart()}`;
  }
  out.push(rest);
  return out.join("\n");
};

export const formatUsage = ({
  version,
  harnessIds,
  defaultHarness,
  rules,
  promptDoc,
}: UsageMeta): string => {
  const harnessOption = wrapText(
    `  --harness <id>        Report only this harness, repeatable (${harnessIds}); a pack is weighed for one (default ${defaultHarness})`,
    " ".repeat(24),
  );
  const rulesLine = wrapText(`Rules: ${rules}.`);
  const fleetNote = wrapText(
    `With --fleet: loadsheet asks each machine of the fleet over ssh for its Scan, counters, names and skill descriptions, by running \`npx -y loadsheet@${version} --scan --days <n>\` there, and reports every machine in one Report. The fleet is the hosts after --fleet, else the one fleetrc's last sync saw ($XDG_STATE_HOME/fleetrc/hosts.json, else ~/.local/state/fleetrc/hosts.json). With neither, run \`npx fleetrc sync\` once or pass --fleet a,b. LOADSHEET_FLEET_COMMAND, split on spaces, replaces \`npx -y loadsheet@${version}\`, to run another build there, such as one not yet on npm.`,
  );
  const footerNote = wrapText(
    `loadsheet changes none of your files. To have your agent apply the fixes you accept, paste it the prompt in ${promptDoc}`,
  );
  return `loadsheet ${version}
Reports which skills, instruction files and MCP servers cost your coding
agents context without being used.

Usage:
  loadsheet [options]
    Scan this machine's sessions: how much of each harness's context is taken
    before you type, and what you can get back
  loadsheet <harness> [--all] [options]
    The same for one harness, item by item
  loadsheet usage [options]
    Sessions, compactions and tokens per project and org, and the settings
    behind them
  loadsheet usage query [<id>] [options]
    Answer a question from the scan cache, such as spend-share;
    \`loadsheet usage query --help\`
  loadsheet usage thread <match> [options]
    One thread's cost, tokens, subagents and tools, by id, id prefix or title
  loadsheet usage audit [options]
    Run every named query, each with its join coverage
  loadsheet <dir | GitHub URL> [options]
    Weigh a skill pack, with no usage data
  loadsheet build [--out <dir>] [options]
    Write the report as a web page to <dir> (default ./loadsheet-report)
  loadsheet --ui [--port <n>] [options]
    Serve the report as a web page on 127.0.0.1
  loadsheet wrapped [--port <n>] [options]
    Serve it open at Wrapped: your last days with your agents, as a story

  <harness>           A harness id, or the part before its dash, such as claude
                      for claude-code.
  <dir | GitHub URL>  A URL is
                      https://github.com/<owner>/<repo>[/tree/<ref>[/<folder>]].
                      A pack in a folder named fleet, build, usage, wrapped or
                      a harness is ./<folder>.

Options:
  --fleet[=<hosts>]     Also ask every other machine of this machine's fleet
                        for its Scan, over ssh, and report them all in one
                        Report. <hosts>, comma-separated hosts and tag:<name>
                        entries, as in --fleet vps,tag:servers, names the
                        fleet. Use --fleet=<host> for a single host named like
                        a harness or usage.
  --scan                Print this machine's Scan as JSON: what each machine of
                        a fleet sends. It holds every session in --days:
                        --harness, --ignore, --via, --exclude-via and --rule
                        shape a Report
  --timeout <seconds>   With --fleet, how long to wait for each machine
                        (default 300)
  --config <path>       Config file (default
                        $XDG_CONFIG_HOME/loadsheet/config.json, else
                        ~/.config/loadsheet/config.json)
  --days <n>            Days of history to read (default 30). Usage keeps every
                        day the machine has a record of; with usage, only the
                        last <n>
${harnessOption}
  --ignore <id>         Leave an item out of the findings, repeatable, as
                        kind:name
  --via <name>          Read only sessions started from this entrypoint,
                        repeatable
  --exclude-via <name>  Skip sessions started from this entrypoint, repeatable
  --rule <id>=off|on    Turn a rule off or on, repeatable
  --rule <id>.<option>=<n>
                        Set a rule's threshold, repeatable
  --no-open             Do not open the report's web page in your browser
  --no-cache            Read every transcript in full and write no cache
  --github              Ask GitHub, through the GitHub CLI (gh), for the state
                        and commits of the pull requests the host's agents
                        opened here, and keep its answers in loadsheet's cache
                        folder: the PR counts of \`loadsheet usage\` then have
                        up-to-date states, follow-up commits and one-shot
                        merges
  --all                 With <harness>, list every skill, not only the heaviest
  --full                Print every finding and fix in full, as text; lift the
                        usage output budget
  --json                Print the Report as JSON: what your agent reads to
                        apply fixes
  -v, --version         Print the version
  -h, --help            Print this help

Flags override the config file; --ignore adds to its list, the others replace
it.
${rulesLine}

${fleetNote}

${footerNote}
`;
};
