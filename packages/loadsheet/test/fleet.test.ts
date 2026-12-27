import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { recordHosts } from "fleethosts";
import { parseReport, parseScan } from "@loadsheet/schema";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { fleetScans, scanOf } from "../src/fleet.ts";
import { remoteShellPath } from "./fleet-host.ts";

// Runs the built CLI, so `pnpm build` comes first.
const cli = fileURLToPath(new URL("../dist/cli.mjs", import.meta.url));
const transcripts = fileURLToPath(new URL("../../harnesses/test/fixtures/", import.meta.url));
const CANARY = "CANARY-LS";
/** What the hosts that send no Scan print, on stdout and stderr; it must reach no output. */
const SECRET = "SECRET-WORD-LS";

/**
 * A machine's home: the harnesses' fixture transcripts and a skill whose description is too long,
 * so expensive-description finds it there, and whose body holds the canary.
 */
const makeHome = (home: string, skill: string) => {
  mkdirSync(join(home, ".claude", "projects", "p"), { recursive: true });
  cpSync(
    join(transcripts, "claude-code", "session.jsonl"),
    join(home, ".claude", "projects", "p", "session.jsonl"),
  );
  mkdirSync(join(home, ".claude", "skills", skill), { recursive: true });
  writeFileSync(
    join(home, ".claude", "skills", skill, "SKILL.md"),
    `---\nname: ${skill}\ndescription: Use when ${"the task comes up again and again, ".repeat(12)}\n---\n\n${CANARY} body.\n`,
  );
};

/**
 * A fake `ssh` on PATH. It logs each call, skips ssh's options and the `--`, and runs the remote
 * command with `sh -c` as host `box`, `extra`, `junk`, `broken` or `slow`, with FLEET_HOST set and HOME at
 * that host's home. The remote shell's hostname is distinct for fleet's self check. Any other
 * host is unreachable: ssh says why, with the secret, and exits 255.
 */
const fakeSsh = (bin: string, log: string, homes: string) => {
  mkdirSync(bin, { recursive: true });
  const remotePath = remoteShellPath(join(bin, "remote"), "loadsheet-fleet-peer");
  writeFileSync(
    join(bin, "ssh"),
    `#!${process.execPath}
import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const probe = args[0] === "-G";
if (probe) args.shift();
while (args[0] === "-o") args.splice(0, 2);
if (args[0] === "--") args.shift();
const [destination, command] = args;
if (probe && destination === "100.64.0.2") {
  process.stdout.write("hostname 100.64.0.2\\nuser test\\nport 22\\n");
  process.exit(0);
}
if (probe) process.exit(1);
const host = destination === "100.64.0.2" ? "box" : destination;
if (!["box", "extra", "junk", "broken", "slow"].includes(host)) {
  process.stderr.write("ssh: connect to host " + host + " port 22: Connection refused ${SECRET}\\n");
  process.exit(255);
}
const home = join(${JSON.stringify(homes)}, host);
const run = spawnSync("sh", ["-c", command], {
  stdio: "inherit",
  env: {
    ...process.env,
    PATH: ${JSON.stringify(remotePath)},
    FLEET_HOST: host,
    HOME: home,
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_CONFIG_HOME: join(home, ".config"),
  },
});
process.exit(run.status ?? 1);
`,
    { mode: 0o755 },
  );
};

/**
 * What LOADSHEET_FLEET_COMMAND runs on a host: loadsheet itself on `box`; on `extra` its Scan with
 * keys the schema does not name, holding the secret; and on the others something that is not a
 * Scan, or no answer in time. With FLEET_ARGV set, each host logs the arguments it was given there.
 */
const remoteScript = (file: string) =>
  writeFileSync(
    file,
    `import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
const host = process.env.FLEET_HOST;
if (process.env.FLEET_ARGV) appendFileSync(process.env.FLEET_ARGV, JSON.stringify(process.argv.slice(2)) + "\\n");
if (host === "box") {
  const run = spawnSync(process.execPath, [${JSON.stringify(cli)}, ...process.argv.slice(2)], { encoding: "utf8", stdio: ["inherit", "pipe", "inherit"] });
  if (process.env.FLEET_SENT) appendFileSync(process.env.FLEET_SENT, JSON.stringify({ ask: process.env.LOADSHEET_SCAN_GZIP, bytes: run.stdout.length, json: run.stdout.startsWith("{") }) + "\\n");
  process.stdout.write(run.stdout);
  process.exit(run.status ?? 1);
}
if (host === "extra") {
  // An older loadsheet ignores the ask and prints JSON.
  const run = spawnSync(process.execPath, [${JSON.stringify(cli)}, ...process.argv.slice(2)], { encoding: "utf8", env: { ...process.env, LOADSHEET_SCAN_GZIP: "" } });
  const scan = JSON.parse(run.stdout);
  scan.note = "${SECRET}";
  scan.items[0].note = "${SECRET}";
  scan.coverage[0].signals.note = "${SECRET}";
  process.stdout.write(JSON.stringify(scan));
  process.exit(0);
}
process.stderr.write("${SECRET} at /home/someone/private\\n");
if (host === "junk") process.stdout.write('{"schema":1,"machine":"${SECRET}","note":"${SECRET}"}\\n');
if (host === "broken") process.exit(1);
if (host === "slow") setTimeout(() => {}, 60_000);
`,
  );

describe("loadsheet with a fleet", { timeout: 20_000 }, () => {
  let root: string;
  let home: string;
  let log: string;
  let env: Record<string, string>;
  /** Records `hosts` in fleetrc's hosts.json, as its sync does. */
  const recorded = (hosts: string[]) => {
    recordHosts(
      {
        program: "fleetrc",
        state: join(root, "state", "fleetrc"),
        config: join(env.XDG_CONFIG_HOME!, "fleetrc"),
      },
      hosts,
    );
  };
  const noFleet =
    "No fleet to ask, so only this machine is read: run `npx fleetrc sync` once, or pass --fleet a,b\n";
  const loadsheet = (args: string[], extra: Record<string, string> = {}) =>
    spawnSync(process.execPath, [cli, ...args], {
      encoding: "utf8",
      cwd: home,
      env: { ...env, ...extra },
    });
  const sshCalls = () => existsSync(log);
  const findings = ["--rule", "expensive-description.maxChars=100"];

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "loadsheet-fleet-"));
    home = join(root, "home");
    log = join(root, "ssh.log");
    makeHome(home, "desk-notes");
    makeHome(join(root, "hosts", "box"), "box-notes");
    makeHome(join(root, "hosts", "extra"), "extra-notes");
    for (const host of ["junk", "broken", "slow"]) mkdirSync(join(root, "hosts", host));
    fakeSsh(join(root, "bin"), log, join(root, "hosts"));
    remoteScript(join(root, "remote.mjs"));
    mkdirSync(join(root, "config", "loadsheet"), { recursive: true });
    // A window long enough to hold the fixtures' days whenever the test runs.
    writeFileSync(
      join(root, "config", "loadsheet", "config.json"),
      JSON.stringify({ window: 3650 }),
    );
    env = {
      PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
      HOME: home,
      XDG_CACHE_HOME: join(root, "cache"),
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_STATE_HOME: join(root, "state"),
      LOADSHEET_FLEET_COMMAND: `${process.execPath} ${join(root, "remote.mjs")}`,
    };
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("merges the other machine's Scan into one Report, with findings from both", () => {
    recorded(["box"]);
    const result = loadsheet(["--fleet", "--json", ...findings]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("Read 2 of 2 machines\n");
    const report = parseReport(JSON.parse(result.stdout));
    // Both machines call themselves this hostname, so the other one goes by its fleet name too.
    const box = `${hostname()} (box)`;
    expect(report.mode).toBe("fleet");
    expect(report.machines.map(({ name, reachable }) => [name, reachable])).toEqual([
      [hostname(), true],
      [box, true],
    ]);
    expect([...new Set(report.coverage.map((row) => row.machine))]).toEqual([hostname(), box]);
    const fixed = Object.fromEntries(
      report.findings.map((finding) => [finding.id, finding.fixes.map((fix) => fix.machine)]),
    );
    expect(fixed).toMatchObject({
      "expensive-description:skill:desk-notes": [hostname()],
      "expensive-description:skill:box-notes": [box],
    });
    expect(result.stdout).not.toContain(CANARY);
    expect(result.stdout).not.toContain(root);
  });

  it("lists a host that sends no Scan with a fixed phrase, and nothing it printed", () => {
    recorded(["box", "extra", "gone", "junk", "broken", "slow"]);
    const json = loadsheet(["--fleet", "--json", "--timeout", "1", ...findings]);
    expect(json.status, json.stderr).toBe(0);
    expect(json.stderr).toBe("Read 3 of 7 machines\n");
    const report = parseReport(JSON.parse(json.stdout));
    // extra's Scan validates, and only the keys the schema names are kept.
    expect(report.machines[2]).toMatchObject({ name: `${hostname()} (extra)`, reachable: true });
    expect(report.findings.map((finding) => finding.id)).toContain(
      "expensive-description:skill:extra-notes",
    );
    expect(report.machines.slice(3)).toEqual([
      { name: "gone", reachable: false, error: "offline" },
      { name: "junk", reachable: false, error: "sent no Scan" },
      { name: "broken", reachable: false, error: "loadsheet failed there" },
      { name: "slow", reachable: false, error: "timed out" },
    ]);
    // The text says the same, from the same Report.
    const text = loadsheet(["--fleet", "--timeout", "1", ...findings]);
    expect(text.status, text.stderr).toBe(0);
    expect(text.stdout).toContain("not read: junk (sent no Scan)");
    for (const output of [json.stdout, json.stderr, text.stdout, text.stderr]) {
      expect(output).not.toContain(SECRET);
      expect(output).not.toContain("/home/someone");
      expect(output).not.toContain(CANARY);
    }
  }, 30_000);

  it("bounds the hosts' usage when loadsheet usage --days bounds this machine's", () => {
    recorded(["box"]);
    const argv = join(root, "argv.log");
    const sent = (args: string[]) => {
      rmSync(argv, { force: true });
      const result = loadsheet(args, { FLEET_ARGV: argv });
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(readFileSync(argv, "utf8")) as string[];
    };
    expect(sent(["usage", "--fleet", "--json", "--days", "30"])).toEqual([
      "usage",
      "--scan",
      "--days",
      "30",
    ]);
    expect(sent(["usage", "--fleet", "--json"])).toEqual(["--scan", "--days", "3650"]);
  });

  it("asks each host for a gzipped Scan, and reads the JSON an older host sends too", () => {
    recorded(["box", "extra"]);
    const sent = join(root, "sent.log");
    rmSync(sent, { force: true });
    const plain = loadsheet(["--scan", "--days", "3650", "--no-cache"]).stdout;
    const result = loadsheet(["--fleet", "--json", "--no-cache", ...findings], {
      FLEET_SENT: sent,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("Read 3 of 3 machines\n");
    const [box, ...rest] = readFileSync(sent, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(rest).toEqual([]);
    expect(box.ask).toBe("1");
    expect(box.json).toBe(false);
    expect(box.bytes).toBeLessThan(plain.length / 4);
    expect(
      parseReport(JSON.parse(result.stdout)).machines.map(({ reachable }) => reachable),
    ).toEqual([true, true, true]);
  }, 30_000);

  it("--scan prints JSON for a person, and gzipped base64 only when LOADSHEET_SCAN_GZIP=1", () => {
    const args = ["--scan", "--days", "3650", "--no-cache"];
    const plain = JSON.parse(loadsheet(args).stdout);
    const gzipped = loadsheet(args, { LOADSHEET_SCAN_GZIP: "1" });
    expect(gzipped.status, gzipped.stderr).toBe(0);
    expect(gzipped.stdout).toMatch(/^[A-Za-z0-9+/]+=*\n$/u);
    const wire = Buffer.from(gzipped.stdout, "base64");
    const decoded = gunzipSync(wire);
    expect(wire.equals(gzipSync(decoded, { level: 3 }))).toBe(true);
    const unzipped = JSON.parse(decoded.toString());
    expect({ ...unzipped, scannedAt: 0 }).toEqual({ ...plain, scannedAt: 0 });
  });

  it("reports this machine alone, exit 0, when no other machine answers", () => {
    recorded(["gone"]);
    const result = loadsheet(["--fleet", "--json"]);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("Read 1 of 2 machines; no other machine could be read\n");
    expect(parseReport(JSON.parse(result.stdout)).machines).toEqual([
      expect.objectContaining({ name: hostname(), reachable: true }),
      { name: "gone", reachable: false, error: "offline" },
    ]);
  });

  /** Runs `check` while fleetrc's hosts.json holds `text`, then takes the file away again. */
  const withHostsFile = (text: string, check: () => void) => {
    const dir = join(root, "state", "fleetrc");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "hosts.json"), text);
    try {
      check();
    } finally {
      rmSync(join(dir, "hosts.json"), { force: true });
    }
  };
  const machinesOf = (result: ReturnType<typeof loadsheet>) => {
    expect(result.status, result.stderr).toBe(0);
    return parseReport(JSON.parse(result.stdout)).machines.map(({ name, reachable }) => [
      name,
      reachable,
    ]);
  };

  it("runs on the hosts fleetrc recorded in hosts.json", () => {
    const checkRecorded = (hosts: string[], check: () => void) => {
      recorded(hosts);
      try {
        check();
      } finally {
        rmSync(join(root, "state", "fleetrc", "hosts.json"), { force: true });
      }
    };
    checkRecorded(["box"], () => {
      const result = loadsheet(["--fleet", "--json"]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe("Read 2 of 2 machines\n");
      expect(machinesOf(result)).toEqual([
        [hostname(), true],
        [`${hostname()} (box)`, true],
      ]);
    });
    // A recorded fleet with no host is no fleet.
    rmSync(log, { force: true });
    checkRecorded([], () => {
      const result = loadsheet(["--fleet", "--json"]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe("");
      expect(parseReport(JSON.parse(result.stdout)).mode).toBe("local");
      expect(sshCalls()).toBe(false);
    });
  });

  it("uses the exact dispatched SSH command for route verification and keeps tags in follow-ups", () => {
    const tailscale = join(root, "bin", "test-tailscale");
    writeFileSync(
      tailscale,
      `#!${process.execPath}\nconsole.log(${JSON.stringify(
        JSON.stringify({
          CurrentTailnet: { MagicDNSEnabled: false },
          Peer: {
            box: {
              HostName: "box",
              TailscaleIPs: ["100.64.0.2"],
              Online: true,
              Tags: ["tag:servers"],
            },
          },
        }),
      )});\n`,
      { mode: 0o755 },
    );
    rmSync(log, { force: true });
    const run = loadsheet(["--fleet=tag:servers", "--no-cache", ...findings], {
      FLEETRC_TAILSCALE: tailscale,
    });
    expect(run.status, run.stderr).toBe(0);
    const calls = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as string[]);
    const probe = calls.find((args) => args[0] === "-G");
    const dispatch = calls.find((args) => args[0] !== "-G");
    expect(probe?.at(-2)).toBe("100.64.0.2");
    expect(dispatch?.at(-2)).toBe("100.64.0.2");
    expect(dispatch?.at(-1)).toBe(probe?.at(-1));
    for (const args of ["claude", "--ui", "--json"])
      expect(run.stdout).toContain(`npx loadsheet ${args} --fleet=tag:servers`);
  });

  it.each([
    ["not JSON", "{"],
    ["another version", JSON.stringify({ version: 2, hosts: ["gone"] })],
    ["a host that is not a string", JSON.stringify({ version: 1, hosts: ["gone", 7] })],
  ])("reads this machine alone and says how to name a fleet when hosts.json is %s", (_, text) => {
    rmSync(log, { force: true });
    withHostsFile(text, () => {
      const result = loadsheet(["--fleet", "--json"]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).toBe(noFleet);
      expect(parseReport(JSON.parse(result.stdout)).mode).toBe("local");
    });
    expect(sshCalls()).toBe(false);
  });

  it("runs on the hosts --fleet lists, before hosts.json", () => {
    withHostsFile("", () => {
      recorded(["gone"]);
      const one = loadsheet(["--fleet", "box", "--json"]);
      expect(one.status, one.stderr).toBe(0);
      expect(one.stderr).toBe("Read 2 of 2 machines\n");
      expect(machinesOf(one)).toEqual([
        [hostname(), true],
        [`${hostname()} (box)`, true],
      ]);
      const two = loadsheet(["--json", "--fleet=box, extra"]);
      expect(two.status, two.stderr).toBe(0);
      expect(two.stderr).toBe("Read 3 of 3 machines\n");
      expect(machinesOf(two)).toEqual([
        [hostname(), true],
        [`${hostname()} (box)`, true],
        [`${hostname()} (extra)`, true],
      ]);
    });
    // Without hosts.json too, and a view after --fleet is no host.
    const argv = join(root, "argv.log");
    rmSync(argv, { force: true });
    const usage = loadsheet(["--fleet", "usage", "--json", "--fleet=box"], { FLEET_ARGV: argv });
    expect(usage.status, usage.stderr).toBe(0);
    expect(usage.stderr).toBe("Read 2 of 2 machines\n");
    expect(JSON.parse(readFileSync(argv, "utf8"))).toEqual(["--scan", "--days", "3650"]);
  });

  it.each([
    [["--fleet=box,,extra"], '--fleet takes comma-separated hosts, got "box,,extra"'],
    [["--fleet="], '--fleet takes comma-separated hosts, got ""'],
    [["--fleet", "box,-oProxyCommand=x"], "--fleet: "],
    [["--fleet=tag:"], "--fleet: "],
  ])("refuses the list in %j before any ssh, exit 2", (args, said) => {
    rmSync(log, { force: true });
    recorded(["box"]);
    const result = loadsheet([...args, "--json"]);
    expect(result.status).toBe(2);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout).error.message.startsWith(said), result.stdout).toBe(true);
    expect(sshCalls()).toBe(false);
  });

  it("leaves a fleet name to the host that has it, whatever another host calls itself", async () => {
    const scan = JSON.parse(loadsheet(["--scan", "--days", "3650"]).stdout);
    const { scans, machines } = await fleetScans(parseScan({ ...scan, machine: "desk" }), [
      {
        host: "alias",
        reachable: true,
        exitCode: 0,
        stdout: JSON.stringify({ ...scan, machine: "build" }),
        stderr: "",
      },
      { host: "build", reachable: false, stdout: "", stderr: "", error: "offline in Tailscale" },
      { host: "build (alias)", reachable: false, stdout: "", stderr: "", error: "refused" },
    ]);
    expect(scans.map((one) => one.machine)).toEqual(["desk", "build #2"]);
    expect(machines).toEqual([
      { name: "build", reachable: false, error: "offline" },
      { name: "build (alias)", reachable: false, error: "offline" },
    ]);
  });

  it("leaves a peer its fleet name even when this machine has the same hostname", async () => {
    const here = parseScan({
      schema: 1,
      tool: "loadsheet@0.0.1",
      machine: "build",
      scannedAt: "2026-01-01T00:00:00.000Z",
      window: ["2026-01-01", "2026-01-01"],
      coverage: [],
      items: [],
      sessions: [],
      cells: [],
    });
    const { scans, machines } = await fleetScans(here, [
      { host: "build", reachable: false, stdout: "", stderr: "", error: "refused" },
    ]);
    expect(scans[0]?.machine).toBe("build (local)");
    expect(machines).toEqual([{ name: "build", reachable: false, error: "offline" }]);
  });

  it("reads no Scan from the end of an output that was cut", async () => {
    const scan = JSON.parse(loadsheet(["--scan", "--days", "3650"]).stdout);
    const sent = { reachable: true, exitCode: 0, stdout: JSON.stringify(scan), stderr: "" };
    const { scans, machines } = await fleetScans(parseScan({ ...scan, machine: "desk" }), [
      { host: "whole", ...sent },
      { host: "cut", ...sent, truncated: true },
    ]);
    expect(scans).toHaveLength(2);
    expect(machines).toEqual([{ name: "cut", reachable: false, error: "sent no Scan" }]);
  });

  it("takes a fleet of empty entries for no fleet", () => {
    rmSync(log, { force: true });
    recorded(["", " "]);
    const result = loadsheet(["--fleet", "--json"]);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(parseReport(JSON.parse(result.stdout)).mode).toBe("local");
    expect(sshCalls()).toBe(false);
  });

  it("reports this machine alone without --fleet, and with no hosts.json", () => {
    rmSync(log, { force: true });
    recorded(["box"]);
    const local = loadsheet(["--json"]);
    expect(local.status).toBe(0);
    expect(local.stderr).toBe("");
    expect(parseReport(JSON.parse(local.stdout)).mode).toBe("local");
    const none = loadsheet(["--fleet", "--json"], { XDG_STATE_HOME: join(root, "no-state") });
    expect(none.status).toBe(0);
    expect(none.stderr).toBe(noFleet);
    expect(parseReport(JSON.parse(none.stdout)).mode).toBe("local");
    expect(sshCalls()).toBe(false);
  });

  it("--scan prints this machine's Scan and nothing else", () => {
    recorded(["box"]);
    rmSync(log, { force: true });
    const result = loadsheet(["--scan", "--days", "3650", "--no-cache"]);
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    const scan = parseScan(JSON.parse(result.stdout));
    expect(scan.machine).toBe(hostname());
    expect(scan.items.map((item) => item.id)).toContain("skill:desk-notes");
    expect(result.stdout).not.toContain(CANARY);
    expect(result.stdout).not.toContain(root);
    expect(sshCalls()).toBe(false);
  });
});

describe("a host's Scan", () => {
  const example = JSON.parse(
    readFileSync(new URL("../../../examples/scan.example.json", import.meta.url), "utf8"),
  ) as Record<string, unknown>;

  it("reads a gzipped Scan as the JSON it holds, and no Scan from a cut, corrupted or oversized one", async () => {
    const json = JSON.stringify(example);
    const sent = (stdout: string, extra: object = {}) => ({
      host: "box",
      reachable: true,
      exitCode: 0,
      stdout,
      stderr: "",
      ...extra,
    });
    const gzipped = gzipSync(json).toString("base64");
    expect(scanOf(sent(`${gzipped}\n`))).toEqual(scanOf(sent(json)));
    expect(typeof scanOf(sent(json))).toBe("object");
    const unread = "sent no Scan";
    // Cut short, one byte changed, a banner first, the output cut by fleethosts, no gzip at all.
    expect(scanOf(sent(gzipped.slice(0, gzipped.length / 2)))).toBe(unread);
    const bytes = gzipSync(json);
    bytes[bytes.length >> 1]! ^= 0xff;
    expect(scanOf(sent(bytes.toString("base64")))).toBe(unread);
    expect(scanOf(sent(`Welcome, 3 updates can be applied\n${gzipped}\n`))).toBe(unread);
    expect(scanOf(sent(`${gzipped}\n`, { truncated: true }))).toBe(unread);
    expect(scanOf(sent(Buffer.from(json).toString("base64")))).toBe(unread);
    // 65 MiB of spaces inflates past the 64 MiB fleethosts keeps of an output.
    const bomb = gzipSync(Buffer.alloc(65 * 1024 * 1024, " ")).toString("base64");
    expect(bomb.length).toBeLessThan(200_000);
    expect(scanOf(sent(bomb))).toBe(unread);
    const here = parseScan({ ...example, machine: "here" });
    const good = sent(gzipped);
    const { scans, machines } = await fleetScans(here, [
      good,
      { ...sent(bomb), host: "oversized" },
      { ...sent(bytes.toString("base64")), host: "broken" },
    ]);
    expect(scans).toEqual([here, scanOf(good)]);
    expect(machines.map(({ error }) => error)).toEqual([unread, unread]);
  });

  it("keeps usage, settings and both new signals, and drops keys the schema does not name", () => {
    const sent = structuredClone(example) as ReturnType<typeof parseScan> & Record<string, unknown>;
    sent.extra = "dropped";
    (sent.usage!.tokens[0] as unknown as Record<string, unknown>).note = "dropped";
    (sent.coverage[0]!.settings as Record<string, unknown>).raw = "dropped";
    const scan = scanOf({
      host: "box",
      reachable: true,
      exitCode: 0,
      stdout: JSON.stringify(sent),
      stderr: "",
    });
    const { $schema: _schema, ...expected } = parseScan(example) as unknown as Record<
      string,
      unknown
    >;
    expect(scan).toEqual(expected);
    expect(JSON.stringify(scan)).not.toContain("dropped");
  });

  it("attributes coverage to a uniquely named peer even when its rows name another machine", async () => {
    const { scans } = await fleetScans(parseScan(example), [
      {
        host: "box",
        reachable: true,
        exitCode: 0,
        stdout: JSON.stringify({ ...example, machine: "remote" }),
        stderr: "",
      },
    ]);
    expect(new Set(scans[1]!.coverage.map((row) => row.machine))).toEqual(new Set(["remote"]));
  });

  it("handles mixed 20-host fleets with bad hosts and rejects malformed scans cleanly", async () => {
    const okJson = JSON.stringify(example);
    const okGzip = `${gzipSync(okJson).toString("base64")}\n`;
    const malformed = structuredClone(example) as Record<string, unknown>;
    (malformed.usage as Record<string, Record<string, unknown>[]>).tokens![0]!.day = "2026-02-30";
    const malformedGzip = `${gzipSync(JSON.stringify(malformed)).toString("base64")}\n`;

    expect(
      scanOf({
        host: "bad-day",
        reachable: true,
        exitCode: 0,
        stdout: malformedGzip,
        stderr: "",
      }),
    ).toBe("sent no Scan");
    expect(
      scanOf({
        host: "bad-json",
        reachable: true,
        exitCode: 0,
        stdout: '{"schema":1,broken',
        stderr: "",
      }),
    ).toBe("sent no Scan");

    const results = [
      ...Array.from({ length: 17 }, (_, i) => ({
        host: `peer-${i}`,
        reachable: true,
        exitCode: 0,
        stdout: i % 2 === 0 ? okGzip : okJson,
        stderr: "",
      })),
      {
        host: "bad-trunc",
        reachable: true,
        exitCode: 0,
        stdout: okGzip.slice(0, okGzip.length >> 1),
        stderr: "",
      },
      {
        host: "bad-schema",
        reachable: true,
        exitCode: 0,
        stdout: malformedGzip,
        stderr: "",
      },
      {
        host: "bad-offline",
        reachable: false,
        stdout: "",
        stderr: "",
        error: "connection refused",
      },
    ];
    const { scans, machines } = await fleetScans(parseScan(example), results);
    expect(scans).toHaveLength(18);
    expect(scans.slice(1).map((scan) => scan.machine)).toEqual(
      results.slice(0, 17).map(({ host }) => `${String(example.machine)} (${host})`),
    );
    for (const scan of scans)
      expect(scan.coverage.every((row) => row.machine === scan.machine)).toBe(true);
    expect(machines).toEqual([
      { name: "bad-trunc", reachable: false, error: "sent no Scan" },
      { name: "bad-schema", reachable: false, error: "sent no Scan" },
      { name: "bad-offline", reachable: false, error: "offline" },
    ]);
  });
});
