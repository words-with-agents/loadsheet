import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { claudeCode, codex, harnesses } from "@loadsheet/harnesses";
import { builtinInventories, claudeCode as packClaudeCode } from "@loadsheet/harnesses/pack";
import { dirFiles, githubFiles } from "@loadsheet/kit/node";
import { defaultConfig, MAX_FILE_BYTES, parseReport } from "@loadsheet/schema";
import { resolveSource } from "skills";
import { create, Header } from "tar";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { parsePackSource, ResolveError, resolvePack } from "../src/index.ts";

vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, rm: vi.fn(fs.rm) };
});

const fixtureDir = join(import.meta.dirname, "fixtures", "pack");
const SKILLS_CONFIG = { telemetry: false } as const;

/** A folder as codeload serves it: gzipped, everything under one `<repo>-<sha>/` folder. */
const tarball = (dir: string): Uint8Array => {
  const out = mkdtempSync(join(tmpdir(), "loadsheet-resolve-test-"));
  try {
    const file = join(out, "pack.tgz");
    const paths = readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1));
    create(
      { gzip: true, sync: true, portable: true, file, cwd: dir, prefix: "pack-0123abc" },
      paths,
    );
    return new Uint8Array(readFileSync(file));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
};

// Build large fixtures in memory so the test itself need not write thousands of files.
const archiveOf = (files: Record<string, string | Buffer>) => {
  const blocks: Buffer[] = [];
  for (const [path, content] of Object.entries(files)) {
    const data = typeof content === "string" ? Buffer.from(content) : content;
    const header = new Header({ path: `pack-sha/${path}`, size: data.length, type: "File" });
    header.encode();
    blocks.push(header.block!, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
};

const skill = (name: string) => `---\nname: ${name}\ndescription: Use for testing.\n---\n`;

/** A fetch that serves one body for every request and records what was asked for. */
const serve = (body: Uint8Array | undefined, status = 200) => {
  const requests: string[] = [];
  const get = (async (url: string) => {
    requests.push(String(url));
    return new Response(body?.slice(), { status });
  }) as typeof fetch;
  return { get, requests };
};

const skillNames = (report: { sheet: { lines: { ref: { kind: string; name: string } }[] }[] }) =>
  report.sheet
    .flatMap((sheet) => sheet.lines)
    .filter((line) => line.ref.kind === "skill")
    .map((line) => line.ref.name)
    .sort();

const codeOf = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ResolveError) return error.code;
    throw error;
  }
  throw new Error("expected a ResolveError");
};

// Any request that does not go through the injected fetch, such as telemetry to skills.sh, lands here.
let globalRequests: string[];
beforeEach(() => {
  globalRequests = [];
  vi.stubGlobal("fetch", async (url: string | URL | Request) => {
    globalRequests.push(String(url instanceof Request ? url.url : url));
    throw new Error("network is off in this test");
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("resolvePack", () => {
  const archive = tarball(fixtureDir);
  const now = new Date("2026-11-25T12:00:00Z");

  it("weighs the same pack with the standalone and full Claude Code defaults", async () => {
    const { get } = serve(archive);
    const report = await resolvePack("acme/pack", { fetch: get, now });
    expect(report).toEqual(
      await resolvePack("acme/pack", {
        fetch: get,
        now,
        harness: claudeCode,
        config: defaultConfig,
      }),
    );
  });

  it("starts cleanup before inventory and waits for it even if inventory fails", async () => {
    const remove = vi.mocked(rm);
    remove.mockClear();
    const failure = new Error("inventory failed");
    await expect(
      resolvePack("acme/pack", {
        fetch: serve(archive).get,
        harness: {
          ...claudeCode,
          inventory: async (files) => {
            expect(remove).toHaveBeenCalledOnce();
            expect(await files.text("skills/alpha/SKILL.md")).toContain("# Alpha");
            throw failure;
          },
        },
      }),
    ).rejects.toBe(failure);
    expect(remove).toHaveBeenCalledOnce();
    expect(() => readdirSync(String(remove.mock.calls[0]![0]))).toThrow(/ENOENT/u);
  });

  it("recognizes the built-in inventories by function, including the standalone one", () => {
    for (const harness of [packClaudeCode, ...harnesses])
      expect(builtinInventories.has(harness.inventory), harness.id).toBe(true);
    expect(builtinInventories.has((files) => claudeCode.inventory(files))).toBe(false);
  });

  it("weighs a nested marketplace identically with 5,000 binary assets around it", async () => {
    const deep = "packages/one/two/three/four/five/six";
    const pack = {
      "SKILL.md": skill("outside"),
      "pack/.claude-plugin/marketplace.json": JSON.stringify({
        metadata: { pluginRoot: "./plugins" },
        plugins: [{ name: "tools", source: "./tools" }],
      }),
      "pack/plugins/tools/skills/build/SKILL.md": skill("build"),
      "pack/.claude-plugin/plugin.json": JSON.stringify({ skills: ["./extra/tool/check"] }),
      "pack/extra/tool/check/SKILL.md": skill("check"),
      "pack/skills.sh.json": JSON.stringify({ paths: [`./${deep}`] }),
      [`pack/${deep}/test/SKILL.md`]: skill("test"),
      "pack/.agents/skills/installed/SKILL.md": skill("installed"),
      "pack/skills-lock.json": JSON.stringify({
        version: 1,
        skills: { installed: { computedHash: "old" } },
      }),
      "pack/.agents/skills/installed/data": "asset",
      "pack/skills/first/SKILL.md": skill("first"),
      "pack/skills/first/docs/guide.md": "Read me",
      "pack/skills/first-a/docs/guide.md": "Outside",
    };
    const source = "acme/pack/pack";
    const expected = await resolvePack(source, { fetch: serve(archiveOf(pack)).get, now });
    expect(skillNames(expected)).toEqual(["build", "check", "first", "test"]);

    const binary = Buffer.alloc(4608, 0xff);
    const assets = Object.fromEntries(
      Array.from({ length: 5000 }, (_, i) => [`pack/packages/p${i}/assets/image.png`, binary]),
    );
    const large = archiveOf({ ...pack, ...assets });
    const report = await resolvePack(source, {
      fetch: serve(large).get,
      now,
      harness: {
        ...claudeCode,
        inventory: async (files) => {
          expect(await files.text("skills/first/docs/guide.md")).toBe("Read me");
          expect(await files.text("skills/first-a/docs/guide.md")).toBeUndefined();
          expect(await files.exists("skills/first-a/docs/guide.md")).toBe(true);
          return claudeCode.inventory(files);
        },
      },
    });
    expect(JSON.stringify(report)).toBe(JSON.stringify(expected));
  });

  it("keeps a root plugin's other files available to inventory", async () => {
    const body = archiveOf({
      "SKILL.md": skill("root") + "[Guide](docs/guide.md)",
      "nested/SKILL.md": skill("nested"),
      ".claude-plugin/plugin.json": JSON.stringify({ name: "tools" }),
      "agents/helper.md": "Help",
      "commands/build.md": "Build",
      "docs/guide.md": "Read me",
    });
    const report = await resolvePack("acme/pack", { fetch: serve(body).get });
    expect(skillNames(report)).toEqual(["tools:root"]);
  });

  it("ignores malformed manifests and includes deep matches only on request", async () => {
    const body = archiveOf({
      ".claude-plugin/plugin.json": "{",
      ".claude-plugin/marketplace.json": "{",
      "skills.sh.json": "{",
      "skills-lock.json": "{",
      "skills/first/SKILL.md": skill("first"),
      "other/level/deep/SKILL.md": skill("deep"),
    });
    const { get } = serve(body);
    expect(skillNames(await resolvePack("acme/pack", { fetch: get }))).toEqual(["first"]);
    expect(skillNames(await resolvePack("acme/pack@deep", { fetch: get }))).toEqual([
      "deep",
      "first",
    ]);
  });

  it.each(["node_modules", ".git"])("excludes explicit subfolders under %s", async (segment) => {
    const folder = `nested/${segment}/pkg`;
    const { get } = serve(archiveOf({ [`${folder}/SKILL.md`]: skill("pkg") }));
    expect(await codeOf(resolvePack(`acme/pack/${folder}`, { fetch: get }))).toBe("not-found");
  });

  it("distinguishes an empty archive from a folder with only unrelated files", async () => {
    const { get } = serve(archiveOf({}));
    expect(await codeOf(resolvePack("acme/pack", { fetch: get }))).toBe("no-skills");
    expect(await codeOf(resolvePack("acme/pack/docs", { fetch: get }))).toBe("not-found");
    const docs = serve(archiveOf({ "docs/README.md": "Read me" }));
    expect(await codeOf(resolvePack("acme/pack/docs", { fetch: docs.get }))).toBe("no-skills");
  });

  it("matches local existence checks for an unread asset outside the skill folder", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loadsheet-resolve-assets-"));
    try {
      mkdirSync(join(dir, "pack", "alpha"), { recursive: true });
      writeFileSync(
        join(dir, "pack", "alpha", "SKILL.md"),
        "---\nname: alpha\ndescription: Use when testing.\n---\n![Diagram](../diagram.png)\n[Missing](../missing.md)\n",
      );
      writeFileSync(join(dir, "pack", "diagram.png"), Buffer.alloc(MAX_FILE_BYTES + 1));
      const { get } = serve(tarball(dir));
      const url = "https://github.com/acme/pack/tree/main/pack";
      const local = await dirFiles(join(dir, "pack"));
      const remote = await githubFiles(url, { fetch: get });
      for (const files of [local, remote]) {
        expect(await files.text("diagram.png")).toBeUndefined();
        const [item] = await claudeCode.inventory(files);
        expect.soft(item?.missingReferences).toBe(1);
      }
      const report = await resolvePack(url, { fetch: get, now });
      expect(
        report.findings.find((finding) => finding.rule === "missing-reference")?.evidence,
      ).toMatchObject({ missing: 1 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("weighs a GitHub tarball as a pack Report that parseReport accepts", async () => {
    const { get, requests } = serve(archive);
    const report = await resolvePack("acme/pack", { fetch: get, now, tool: "loadsheet@test" });

    expect(parseReport(report)).toEqual(report);
    expect(report).toMatchObject({
      mode: "pack",
      source: "https://github.com/acme/pack",
      tool: "loadsheet@test",
      generatedAt: now.toISOString(),
    });
    expect(requests).toEqual(["https://codeload.github.com/acme/pack/tar.gz/HEAD"]);
    const lines = report.sheet[0]!.lines;
    expect(new Set(lines.map((line) => line.path))).toEqual(
      new Set(["skills/alpha", "skills/beta"]),
    );
    for (const line of lines) {
      expect(line.description).toMatch(/^Use when/u);
      expect(line.tokens.value).toBeGreaterThan(0);
      expect(line.pack).toBe("acme/pack");
    }
  });

  it("discovers fenced descriptions and weighs the full bodies, including horizontal rules", async () => {
    const body = "Section one\n---\nSection two\n";
    const pack = archiveOf({
      "skills/lf/SKILL.md": skill("lf") + body,
      "skills/crlf/SKILL.md": skill("crlf").replaceAll("\n", "\r\n") + body,
      "skills/bom/SKILL.md": "\uFEFF" + skill("bom") + body,
      "skills/literal/SKILL.md":
        "---\nname: literal\ndescription: |\n  One --- two\n  Three\n---\n" + body,
      "skills/folded/SKILL.md": "---\nname: folded\ndescription: >\n  One\n  Two\n---\n" + body,
      "skills/end/SKILL.md": skill("end").trimEnd(),
      "skills/spaces/SKILL.md": skill("spaces").trimEnd() + "   \n" + body,
      "skills/missing/SKILL.md": body,
      "skills/unclosed/SKILL.md": "---\nname: unclosed\ndescription: No closing fence\n",
      "skills/invalid/SKILL.md": "---\nname: [broken: yaml: :\n---\n" + body,
      "skills/internal/SKILL.md":
        "---\nname: internal\ndescription: Private.\nmetadata:\n  internal: true\n---\n" + body,
    });
    const { get } = serve(pack);
    const report = await resolvePack("acme/pack", { fetch: get });
    const names = ["bom", "crlf", "end", "folded", "lf", "literal", "spaces"];
    expect(skillNames(report)).toEqual(names);
    for (const line of report.sheet[0]!.lines)
      expect(line.chars.body).toBe(line.ref.name === "end" ? 0 : body.length);
    const internal = await resolvePack("acme/pack@internal", { fetch: get });
    expect(skillNames(internal)).toEqual([...names, "internal"].sort());
  });

  it("finds the skills resolveSource finds in the same folder", async () => {
    const expected = await resolveSource(fixtureDir, { config: SKILLS_CONFIG });
    await expected.dispose();
    const report = await resolvePack("https://github.com/acme/pack", { fetch: serve(archive).get });

    // The nested skill, the internal one and the one with no description are not installed.
    expect(skillNames(report)).toEqual(expected.skills.map((skill) => skill.name).sort());
    expect(skillNames(report)).toEqual(["alpha", "beta"]);
  });

  it("lists internal skills when one is asked for by name, as skills add does", async () => {
    const expected = await resolveSource(fixtureDir, {
      config: { ...SKILLS_CONFIG, includeInternal: true },
    });
    await expected.dispose();
    const report = await resolvePack("acme/pack@hidden", { fetch: serve(archive).get });
    expect(skillNames(report)).toEqual(expected.skills.map((skill) => skill.name).sort());
    expect(skillNames(report)).toContain("hidden");
  });

  it("reads a folder at a ref", async () => {
    const { get, requests } = serve(archive);
    const report = await resolvePack("https://github.com/acme/pack/tree/v1.2.0/skills/beta", {
      fetch: get,
    });
    expect(requests).toEqual(["https://codeload.github.com/acme/pack/tar.gz/v1.2.0"]);
    expect(report.source).toBe("https://github.com/acme/pack/tree/v1.2.0/skills/beta");
    // A SKILL.md at the folder's root is the one skill, as in skills add.
    expect(skillNames(report)).toEqual(["beta"]);
    expect(report.sheet[0]!.lines[0]!.path).toBe("SKILL.md");
  });

  it("sends nothing to skills.sh or anywhere but the injected fetch", async () => {
    const { get, requests } = serve(archive);
    await resolvePack("acme/pack", { fetch: get });
    expect(requests.every((url) => url.startsWith("https://codeload.github.com/"))).toBe(true);
    expect(globalRequests).toEqual([]);
  });

  it.each([
    "/etc",
    "./skills",
    "../skills",
    ".",
    "~/skills",
    "C:\\skills",
    "file:///etc/passwd",
    "file:skills",
    "ssh://git@github.com/acme/pack.git",
    "git@github.com:acme/pack.git",
    "https://gitlab.com/acme/pack",
    "https://example.com/.well-known/skills",
    "https://github.com/acme/pack/tree/main/../../etc",
    "acme/pack/../../etc",
    "acme",
    "",
  ])("rejects %j before any fetch", async (input) => {
    const { get, requests } = serve(archive);
    expect(await codeOf(resolvePack(input, { fetch: get }))).toBe("unsupported-source");
    expect(requests).toEqual([]);
    expect(globalRequests).toEqual([]);
  });

  it("stops at maxBytes", async () => {
    expect(
      await codeOf(resolvePack("acme/pack", { fetch: serve(archive).get, maxBytes: 100 })),
    ).toBe("too-large");
    // A small gzip that unpacks past the limit.
    const bomb = gzipSync(new Uint8Array(4 * 1024 * 1024));
    expect(bomb.length).toBeLessThan(1024 * 1024);
    expect(
      await codeOf(resolvePack("acme/pack", { fetch: serve(bomb).get, maxBytes: 1024 * 1024 })),
    ).toBe("too-large");
  });

  it("says not-found for a missing repository, ref or folder", async () => {
    expect(await codeOf(resolvePack("acme/missing", { fetch: serve(undefined, 404).get }))).toBe(
      "not-found",
    );
    expect(
      await codeOf(resolvePack("acme/pack/no-such-folder", { fetch: serve(archive).get })),
    ).toBe("not-found");
  });

  it("says no-skills for a repository without any", async () => {
    // Its one SKILL.md has no description, so skills skips it.
    const broken = tarball(join(fixtureDir, "broken"));
    expect(await codeOf(resolvePack("acme/broken", { fetch: serve(broken).get }))).toBe(
      "no-skills",
    );
  });

  it("says timeout when the signal aborts", async () => {
    const controller = new AbortController();
    const get = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(init.signal!.reason));
        controller.abort(new DOMException("timed out", "TimeoutError"));
      })) as typeof fetch;
    expect(await codeOf(resolvePack("acme/pack", { fetch: get, signal: controller.signal }))).toBe(
      "timeout",
    );
  });

  it("says timeout when the signal aborts mid-stream", async () => {
    const controller = new AbortController();
    const get = (async () => {
      let sent = false;
      const stream = new ReadableStream<Uint8Array>({
        pull(c) {
          if (!sent) {
            sent = true;
            c.enqueue(archive.subarray(0, 16));
            return;
          }
          return new Promise(() => {});
        },
      });
      return new Response(stream, { status: 200 });
    }) as typeof fetch;
    setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), 20);
    expect(await codeOf(resolvePack("acme/pack", { fetch: get, signal: controller.signal }))).toBe(
      "timeout",
    );
  });

  it("weighs a codex pack with plugin manifest and openai.yaml policy under streaming filter", async () => {
    const body = archiveOf({
      "skills/hidden-skill/SKILL.md": `${skill("hidden-skill")}[Ref](../../docs/ref.md)\n[Gone](../../docs/gone.md)\n`,
      "skills/hidden-skill/agents/openai.yaml": "policy:\n  allow_implicit_invocation: false\n",
      "docs/ref.md": "exists",
      "assets/huge.bin": Buffer.alloc(16 * 1024, 0xaa),
    });
    const report = await resolvePack("acme/pack", {
      fetch: serve(body).get,
      harness: codex,
      now,
    });
    const line = report.sheet[0]!.lines[0]!;
    expect(line.ref.name).toBe("hidden-skill");
    // allow_implicit_invocation: false sets listed chars to 0, so listed tokens are 0.
    expect(line.tokens.value).toBe(0);
    expect(
      report.findings.find((finding) => finding.rule === "missing-reference")?.evidence,
    ).toMatchObject({ missing: 1 });

    const rootPlugin = archiveOf({
      ".codex-plugin/plugin.json": JSON.stringify({ name: "myplug" }),
      "SKILL.md": skill("root-codex"),
    });
    const rootReport = await resolvePack("acme/pack", {
      fetch: serve(rootPlugin).get,
      harness: codex,
      now,
    });
    expect(skillNames(rootReport)).toEqual(["myplug:root-codex"]);
  });

  it("produces identical reports when the tarball arrives in 13-byte chunks", async () => {
    const expected = await resolvePack("acme/pack", { fetch: serve(archive).get, now });
    const chunked = (async () => {
      let off = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (off >= archive.byteLength) {
            controller.close();
            return;
          }
          controller.enqueue(archive.subarray(off, Math.min(off + 13, archive.byteLength)));
          off += 13;
        },
      });
      return new Response(stream, { status: 200 });
    }) as typeof fetch;
    const actual = await resolvePack("acme/pack", { fetch: chunked, now });
    expect(actual).toEqual(expected);
  });
});

describe("parsePackSource", () => {
  it.each([
    ["acme/pack", { owner: "acme", repo: "pack" }],
    ["acme/pack.git", { owner: "acme", repo: "pack" }],
    ["acme/pack/skills/beta", { owner: "acme", repo: "pack", subpath: "skills/beta" }],
    ["acme/pack@v1.2.0", { owner: "acme", repo: "pack", ref: "v1.2.0" }],
    [
      "acme/pack@0123456789abcdef0123456789abcdef01234567",
      { owner: "acme", repo: "pack", ref: "0123456789abcdef0123456789abcdef01234567" },
    ],
    ["acme/pack@beta", { owner: "acme", repo: "pack", skill: "beta" }],
    ["acme/pack#main", { owner: "acme", repo: "pack", ref: "main" }],
    ["acme/pack#main@beta", { owner: "acme", repo: "pack", ref: "main", skill: "beta" }],
    ["github:acme/pack", { owner: "acme", repo: "pack" }],
    ["vercel-labs/vercel-skills", { owner: "vercel-labs", repo: "agent-skills" }],
    ["https://github.com/acme/pack", { owner: "acme", repo: "pack" }],
    ["github.com/acme/pack", { owner: "acme", repo: "pack" }],
    ["https://www.github.com/acme/pack.git#dev", { owner: "acme", repo: "pack", ref: "dev" }],
    ["https://github.com/acme/pack/tree/main", { owner: "acme", repo: "pack", ref: "main" }],
    [
      "https://github.com/acme/pack/tree/main/skills/a%20b/",
      { owner: "acme", repo: "pack", ref: "main", subpath: "skills/a b" },
    ],
    // As in skills, anything after owner/repo other than tree/ names the repository.
    ["https://github.com/acme/pack/blob/main/README.md", { owner: "acme", repo: "pack" }],
  ])("%s", (input, expected) => {
    expect(parsePackSource(input)).toEqual(expected);
  });
});
