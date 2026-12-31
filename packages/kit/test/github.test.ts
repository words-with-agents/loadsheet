import { constants, gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  ArchiveFolderNotFoundError,
  ArchiveTooLargeError,
  githubFiles,
  githubUrl,
  parseGithubUrl,
  readTar,
} from "../src/node/index.ts";

const encoder = new TextEncoder();

// A tar header: name, mode, uid, gid, size, mtime, checksum, type, then ustar magic and prefix.
const header = (name: string, size: number, type: string, prefix = "") => {
  const block = new Uint8Array(512);
  const put = (text: string, offset: number) => block.set(encoder.encode(text), offset);
  put(name, 0);
  put("0000644\0", 100);
  put("0000000\0", 108);
  put("0000000\0", 116);
  put(`${size.toString(8).padStart(11, "0")}\0`, 124);
  put("00000000000\0", 136);
  put("        ", 148);
  put(type, 156);
  put("ustar\0", 257);
  put("00", 263);
  put(prefix, 345);
  const sum = block.reduce((total, byte) => total + byte, 0);
  put(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return block;
};

const padded = (bytes: Uint8Array) => {
  const out = new Uint8Array(Math.ceil(bytes.length / 512) * 512);
  out.set(bytes);
  return out;
};

type Entry = { name: string; text?: string; type?: string; prefix?: string };

const tar = (entries: Entry[]) => {
  const blocks: Uint8Array[] = [];
  for (const { name, text = "", type = "0", prefix } of entries) {
    const data = encoder.encode(text);
    blocks.push(header(name, data.length, type, prefix), padded(data));
  }
  blocks.push(new Uint8Array(1024));
  const out = new Uint8Array(blocks.reduce((total, block) => total + block.length, 0));
  let offset = 0;
  for (const block of blocks) {
    out.set(block, offset);
    offset += block.length;
  }
  return out;
};

const paxRecord = (key: string, value: string) => {
  const body = ` ${key}=${value}\n`;
  const bodyBytes = encoder.encode(body).byteLength;
  let length = bodyBytes + 1;
  while (String(length).length + bodyBytes !== length) length++;
  return `${length}${body}`;
};

const longName = `repo-sha/skills/${"deep/".repeat(30)}SKILL.md`;

const archive = tar([
  { name: "pax_global_header", type: "g", text: paxRecord("comment", "sha") },
  { name: "repo-sha/", type: "5" },
  { name: "repo-sha/README.md", text: "# Readme\n" },
  { name: "SKILL.md", prefix: "repo-sha/skills/a", text: "---\nname: a\n---\nbody é\n" },
  { name: "PaxHeader", type: "x", text: paxRecord("path", longName) },
  { name: "truncated-name", text: "deep" },
  { name: "repo-sha/link", type: "2" },
  { name: "repo-sha/node_modules/x/SKILL.md", text: "skip" },
]);

describe("readTar", () => {
  it("reads regular files with ustar prefixes and pax paths, and skips the rest", () => {
    const files = readTar(archive);
    expect([...files.keys()]).toEqual([
      "repo-sha/README.md",
      "repo-sha/skills/a/SKILL.md",
      longName,
      "repo-sha/node_modules/x/SKILL.md",
    ]);
    expect(new TextDecoder().decode(files.get("repo-sha/skills/a/SKILL.md"))).toBe(
      "---\nname: a\n---\nbody é\n",
    );
    expect(new TextDecoder().decode(files.get(longName))).toBe("deep");
  });

  it("reads a GNU long name", () => {
    const name = `${"x".repeat(150)}.md`;
    const files = readTar(
      tar([
        { name: "././@LongLink", type: "L", text: `${name}\0` },
        { name: "short", text: "1" },
      ]),
    );
    expect([...files.keys()]).toEqual([name]);
  });
});

describe("githubUrl", () => {
  it("drops credentials, the query and the fragment", () => {
    expect(githubUrl("https://user:secret@github.com/o/r.git?token=secret#readme")).toBe(
      "https://github.com/o/r",
    );
    expect(githubUrl("https://github.com/o/r/tree/v1/packs/a%20b/?x=/home/someone")).toBe(
      "https://github.com/o/r/tree/v1/packs/a%20b",
    );
  });
});

describe("parseGithubUrl", () => {
  it.each([
    ["https://github.com/o/r", { owner: "o", repo: "r" }],
    ["https://github.com/o/r.git", { owner: "o", repo: "r" }],
    ["https://github.com/o/r/tree/main", { owner: "o", repo: "r", ref: "main" }],
    [
      "https://github.com/o/r/tree/abc123/harness/pack/",
      { owner: "o", repo: "r", ref: "abc123", subdir: "harness/pack" },
    ],
  ])("%s", (url, expected) => {
    expect(parseGithubUrl(url)).toEqual(expected);
  });

  it.each([
    ["https://gitlab.com/o/r", /Only github.com/],
    ["https://github.com/o", /Not a GitHub repository URL/],
    ["https://github.com/o/r/blob/main/x", /Not a GitHub repository URL/],
    ["github.com/o/r", /Not a URL/],
  ])("rejects %s", (url, message) => {
    expect(() => parseGithubUrl(url)).toThrow(message);
  });
});

describe("githubFiles", () => {
  const serve = (status: number, body?: Uint8Array) => {
    const requests: string[] = [];
    const get = (async (url: string) => {
      requests.push(url);
      return new Response(body, { status });
    }) as typeof fetch;
    return { get, requests };
  };

  it("downloads the default branch and strips codeload's top folder", async () => {
    const { get, requests } = serve(200, gzipSync(archive));
    const files = await githubFiles("https://github.com/o/r", { fetch: get });
    expect(requests).toEqual(["https://codeload.github.com/o/r/tar.gz/HEAD"]);
    expect(files.name).toBe("o/r");
    expect(files.paths).toEqual([
      "README.md",
      "skills/a/SKILL.md",
      longName.slice("repo-sha/".length),
    ]);
    expect(await files.text("skills/a/SKILL.md")).toBe("---\nname: a\n---\nbody é\n");
  });

  it("decodes a file only on its first read and keeps oversized files visible", async () => {
    const binary = new Uint8Array(513).fill(0xff);
    binary.set([0xef, 0xbb, 0xbf, 0, 0xc3, 0xa9]);
    const body = gzipSync(
      Buffer.concat([
        header("repo-sha/data.bin", binary.length, "0"),
        padded(binary),
        header("repo-sha/unused.bin", 512, "0"),
        binary.subarray(0, 512),
        header("repo-sha/assets/large", 514, "0"),
        new Uint8Array(1024),
        new Uint8Array(1024),
      ]),
    );
    const expected = new TextDecoder().decode(binary);
    const decode = vi.spyOn(TextDecoder.prototype, "decode");
    // Header fields are shorter than any of the file bodies.
    const decoded = () => decode.mock.calls.filter(([bytes]) => (bytes?.byteLength ?? 0) >= 512);
    try {
      const files = await githubFiles("https://github.com/o/r", {
        fetch: serve(200, body).get,
        maxBytes: binary.length,
      });
      expect(files.paths).toEqual(["data.bin", "unused.bin"]);
      expect(files).not.toHaveProperty("size");
      expect(await files.exists(".")).toBe(true);
      expect(await files.exists("assets")).toBe(true);
      expect(await files.exists("assets/large")).toBe(true);
      expect(await files.exists("missing")).toBe(false);
      expect(await files.text("assets/large")).toBeUndefined();
      expect(await files.text("missing")).toBeUndefined();
      expect(decoded()).toHaveLength(0);
      expect(await files.text("data.bin")).toBe(expected);
      expect(await files.text("data.bin")).toBe(expected);
      expect(decoded()).toHaveLength(1);
    } finally {
      decode.mockRestore();
    }
  });

  it("finds skipped paths and their ancestors across punctuation in an unsorted archive", async () => {
    const paths = [
      "a/b/é/📄.md",
      "a/b.txt",
      "a/b-c",
      "a/b/éclair",
      "a/b/é/📄.md",
      ...Array.from({ length: 300 }, (_, i) => `extra/folder-${i}/file`),
    ];
    const body = gzipSync(tar(paths.map((path) => ({ name: `repo-sha/${path}` }))));
    const files = await githubFiles("https://github.com/o/r", {
      fetch: serve(200, body).get,
      keep: () => false,
    });
    expect(files.paths).toEqual([]);
    for (const path of [...paths, "a", "a/b", "a/b/é", "extra/folder-299"]) {
      expect(await files.exists(path), path).toBe(true);
    }
    for (const path of ["a/b-", "a/b.", "a/b/", "a/b/é/📄", "a/b\0", "b/é", "extra/folder-300"]) {
      expect(await files.exists(path), path).toBe(false);
    }
  });

  it("indexes full-width ASCII names alongside GNU, PAX, Unicode and prefixed names", async () => {
    const root = "repo-sha/skills/";
    const exact = "a".repeat(100 - root.length);
    const shared = "x".repeat(12000);
    const names = ["z", exact, ".github/a", "a/node_modules-x/b", "é", "a", "a"];
    const body = gzipSync(
      tar([
        { name: "repo-sha/skills-other/wrong" },
        ...names.map((name) => ({ name: root + name })),
        { name: root + "a/.git/x" },
        { name: root + "node_modules/x" },
        { name: "file", prefix: "repo-sha/skills/dir" },
        { name: "././@LongLink", type: "L", text: root + shared + "z\0" },
        { name: "short" },
        { name: "PaxHeader", type: "x", text: paxRecord("path", root + shared + "a") },
        { name: "short" },
      ]),
    );
    const files = await githubFiles("https://github.com/o/r/tree/v1/skills", {
      fetch: serve(200, body).get,
      keep: (name) => name === exact,
    });
    expect(files.paths).toEqual([exact]);
    for (const name of [...names, "dir/file", shared + "a", shared + "z"])
      expect(await files.exists(name)).toBe(true);
    for (const name of ["wrong", "a/.git", "node_modules", shared + "b", exact + "x"])
      expect(await files.exists(name)).toBe(false);
  });

  it("narrows to a folder at a ref", async () => {
    const { get, requests } = serve(200, gzipSync(archive));
    const files = await githubFiles("https://github.com/o/r/tree/v1/skills/a", { fetch: get });
    expect(requests).toEqual(["https://codeload.github.com/o/r/tar.gz/v1"]);
    expect(files.paths).toEqual(["SKILL.md"]);
  });

  it.each([
    { name: "repo-sha/skills-old/SKILL.md", type: "0" },
    { name: "repo-sha/z/", type: "5" },
    { name: "repo-sha/z", type: "2" },
  ])("stops downloading at the first outside entry of type $type", async (outside) => {
    const early = tar([
      { name: "repo-sha/.agents/a.md", text: "before" },
      { name: "repo-sha/skills/a/SKILL.md", text: "a" },
      { name: "repo-sha/skills/node_modules/x.md", text: "skip" },
      { name: "repo-sha/skills/z/SKILL.md", text: "z" },
      outside,
    ]);
    // A flushed gzip without its end: the connection never delivers the rest.
    const gzipped = gzipSync(early.subarray(0, -1024), { finishFlush: constants.Z_SYNC_FLUSH });
    let cancelled = false;
    const get = (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start: (controller) => controller.enqueue(gzipped),
          cancel: () => {
            cancelled = true;
          },
        }),
      )) as typeof fetch;
    const files = await githubFiles("https://github.com/o/r/tree/v1/skills", { fetch: get });
    expect(files.paths).toEqual(["a/SKILL.md", "z/SKILL.md"]);
    expect(await files.text("z/SKILL.md")).toBe("z");
    expect(cancelled).toBe(true);
  });

  it.each([true, false])(
    "handles a dropped connection with folder complete = %s",
    async (complete) => {
      const bytes = tar([{ name: "repo/skills/a" }, { name: "repo/z" }]);
      const chunk = gzipSync(bytes.subarray(0, complete ? 1024 : 512), {
        finishFlush: constants.Z_SYNC_FLUSH,
      });
      const get = (async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start: (controller) => controller.enqueue(chunk),
            pull: (controller) => controller.error(new Error("dropped")),
          }),
        )) as typeof fetch;
      const result = githubFiles("https://github.com/o/r/tree/v1/skills", { fetch: get });
      if (complete) expect((await result).paths).toEqual(["a"]);
      else await expect(result).rejects.toThrow("dropped");
    },
  );

  it("does not count unread trailing data against the archive limit", async () => {
    const body = gzipSync(
      tar([{ name: "repo/skills/a" }, { name: "repo/z", text: "z".repeat(131072) }]),
    );
    const options = { fetch: serve(200, body).get, maxArchiveBytes: 65536 };
    const files = await githubFiles("https://github.com/o/r/tree/v1/skills", options);
    expect(files.paths).toEqual(["a"]);
    await expect(githubFiles("https://github.com/o/r", options)).rejects.toBeInstanceOf(
      ArchiveTooLargeError,
    );
  });

  it("says when the folder is not there", async () => {
    const { get } = serve(200, gzipSync(archive));
    await expect(
      githubFiles("https://github.com/o/r/tree/v1/nope", { fetch: get }),
    ).rejects.toThrow("o/r@v1 has no folder nope");
  });

  it("explains a 404 for a repository and for a ref", async () => {
    await expect(githubFiles("https://github.com/o/r", { fetch: serve(404).get })).rejects.toThrow(
      "GitHub repository o/r not found, or it is private",
    );
    await expect(
      githubFiles("https://github.com/o/r/tree/x", { fetch: serve(404).get }),
    ).rejects.toThrow("GitHub has no ref x in o/r");
  });

  it("stops at maxArchiveBytes, gzipped or unpacked", async () => {
    const gzipped = gzipSync(archive);
    const tooSmall = { fetch: serve(200, gzipped).get, maxArchiveBytes: gzipped.length - 1 };
    await expect(githubFiles("https://github.com/o/r", tooSmall)).rejects.toThrow(
      ArchiveTooLargeError,
    );
    // A small gzip that unpacks past the limit is stopped while unpacking.
    const unpacked = { fetch: serve(200, gzipped).get, maxArchiveBytes: archive.length - 1 };
    expect(gzipped.length).toBeLessThan(archive.length - 1);
    await expect(githubFiles("https://github.com/o/r", unpacked)).rejects.toThrow(
      ArchiveTooLargeError,
    );
    const roomy = { fetch: serve(200, gzipped).get, maxArchiveBytes: archive.length };
    expect((await githubFiles("https://github.com/o/r", roomy)).paths).toContain("README.md");
  });

  it("handles chunk boundaries, base-256 sizes, regular file types, GNU/PAX names and skip rules", async () => {
    const base256Header = (name: string, size: number, type = "0") => {
      const block = header(name, 0, type);
      block[124] = 0x80;
      let rest = size;
      for (let i = 135; i >= 125; i--) {
        block[i] = rest & 0xff;
        rest = Math.floor(rest / 256);
      }
      return block;
    };

    const gnuPath = `repo-sha/skills/${"g".repeat(120)}/SKILL.md`;
    const paxUtf8 = `repo-sha/café/${"p".repeat(110)}/guide.md`;
    const bodyText = "x".repeat(777);
    const bodyBytes = encoder.encode(bodyText);
    const tarBytes = Buffer.concat([
      header("pax_global_header", paxRecord("comment", "global").length, "g"),
      padded(encoder.encode(paxRecord("comment", "global"))),
      header("././@LongLink", gnuPath.length + 1, "L"),
      padded(encoder.encode(`${gnuPath}\0`)),
      header("truncated", 5, "\0"),
      padded(encoder.encode("nul-0")),
      header("PaxHeader", encoder.encode(paxRecord("path", paxUtf8)).byteLength, "x"),
      padded(encoder.encode(paxRecord("path", paxUtf8))),
      base256Header("truncated", bodyBytes.byteLength, "7"),
      padded(bodyBytes),
      header("file.md", 4, "0", "repo-sha/ustar/dir"),
      padded(encoder.encode("data")),
      header("repo-sha/.git/config", 3, "0"),
      padded(encoder.encode("bad")),
      header("repo-sha/.github/workflows/ci.yml", 2, "0"),
      padded(encoder.encode("ok")),
      header("repo-sha/pkg/node_modules/a/index.js", 2, "0"),
      padded(encoder.encode("no")),
      header("repo-sha/pkg/my_node_modules/a/index.js", 3, "0"),
      padded(encoder.encode("yes")),
      new Uint8Array(1024),
    ]);
    const gzipped = gzipSync(tarBytes);

    // Feed 7-byte compressed chunks to split headers, pax/gnu metadata, bodies and padding.
    const chunkedFetch = (async () => {
      let off = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (off >= gzipped.byteLength) {
            controller.close();
            return;
          }
          controller.enqueue(gzipped.subarray(off, Math.min(off + 7, gzipped.byteLength)));
          off += 7;
        },
      });
      return new Response(stream, { status: 200 });
    }) as typeof fetch;

    const files = await githubFiles("https://github.com/o/r", { fetch: chunkedFetch });
    expect(files.paths).toEqual([
      ".github/workflows/ci.yml",
      paxUtf8.slice("repo-sha/".length),
      "pkg/my_node_modules/a/index.js",
      gnuPath.slice("repo-sha/".length),
      "ustar/dir/file.md",
    ]);
    expect(await files.text(gnuPath.slice("repo-sha/".length))).toBe("nul-0");
    expect(await files.text(paxUtf8.slice("repo-sha/".length))).toBe(bodyText);
    expect(await files.text("ustar/dir/file.md")).toBe("data");
    expect(await files.exists(".git")).toBe(false);
    expect(await files.exists(".git/config")).toBe(false);
    expect(await files.exists("pkg/node_modules")).toBe(false);
    expect(await files.exists("pkg/my_node_modules")).toBe(true);
    expect(await files.exists("café")).toBe(true);
    expect(await files.exists(paxUtf8.slice("repo-sha/".length))).toBe(true);
    expect(await files.exists("ustar/di")).toBe(false);
    expect(await files.exists("ustar/dir/")).toBe(false);
  });

  it("skips bodies filtered by keep while keeping them visible to exists", async () => {
    const files = await githubFiles("https://github.com/o/r", {
      fetch: serve(200, gzipSync(archive)).get,
      keep: (path) => path.endsWith("SKILL.md"),
    });
    expect(files.paths).toEqual(["skills/a/SKILL.md", longName.slice("repo-sha/".length)]);
    expect(await files.text("README.md")).toBeUndefined();
    expect(await files.exists("README.md")).toBe(true);
    expect(await files.exists("skills")).toBe(true);
    expect(await files.exists("skills/a")).toBe(true);
    expect(await files.text("skills/a/SKILL.md")).toBe("---\nname: a\n---\nbody é\n");
  });

  it("throws ArchiveFolderNotFoundError for a missing subfolder", async () => {
    await expect(
      githubFiles("https://github.com/o/r/tree/v1/nope", {
        fetch: serve(200, gzipSync(archive)).get,
      }),
    ).rejects.toBeInstanceOf(ArchiveFolderNotFoundError);
  });

  it("aborts cleanly while reading a stalled response stream", async () => {
    const controller = new AbortController();
    let cancelled = false;
    const stalledFetch = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        pull() {
          return new Promise(() => {});
        },
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stream, { status: 200 });
    }) as typeof fetch;

    const pending = githubFiles("https://github.com/o/r", {
      fetch: stalledFetch,
      signal: controller.signal,
    });
    setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), 20);
    await expect(pending).rejects.toThrow("timed out");
    expect(cancelled).toBe(true);
  });

  it("enforces maxArchiveBytes on Content-Length and on an all-zeros gzip bomb", async () => {
    let cancelled = false;
    const headerFetch = (async () => {
      const stream = new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
      });
      return new Response(stream, { status: 200, headers: { "content-length": "999999" } });
    }) as typeof fetch;
    await expect(
      githubFiles("https://github.com/o/r", { fetch: headerFetch, maxArchiveBytes: 100 }),
    ).rejects.toThrow(ArchiveTooLargeError);
    expect(cancelled).toBe(true);

    const bomb = gzipSync(new Uint8Array(2 * 1024 * 1024));
    expect(bomb.byteLength).toBeLessThan(100_000);
    await expect(
      githubFiles("https://github.com/o/r", {
        fetch: serve(200, bomb).get,
        maxArchiveBytes: 256 * 1024,
      }),
    ).rejects.toThrow(ArchiveTooLargeError);
  });
});
