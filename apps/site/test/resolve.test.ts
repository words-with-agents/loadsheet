import { gzipSync } from "node:zlib";
import { H3 } from "nitro/h3";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";

const limiter = vi.hoisted(() => ({ requireRateLimit: vi.fn(async () => {}) }));
vi.mock("vite-hub/rate-limit", () => limiter);

const { default: resolve } = await import("../server/api/resolve.get.ts");
const app = new H3().get("/api/resolve", resolve);

/** One skill as codeload serves a repository: gzipped, under one `<repo>-<sha>/` folder. */
const tarball = (() => {
  const body = new TextEncoder().encode(
    "---\nname: alpha\ndescription: Use when the test needs a skill.\n---\n\nAlpha.\n",
  );
  const header = new Uint8Array(512);
  const put = (text: string, at: number) => header.set(new TextEncoder().encode(text), at);
  put("pack-0123abc/skills/alpha/SKILL.md", 0);
  put(body.length.toString(8).padStart(11, "0"), 124);
  put("0", 156);
  const data = new Uint8Array(512);
  data.set(body);
  return new Uint8Array(gzipSync(Buffer.concat([header, data, new Uint8Array(1024)])));
})();

/** GitHub as the route sees it: every download asked for, in order. */
let downloads: string[];
let answer: () => Response | Promise<Response>;
const get = (source: string) => app.request(`/api/resolve?source=${encodeURIComponent(source)}`);

beforeEach(() => {
  downloads = [];
  answer = () => new Response(tarball.slice());
  vi.stubGlobal("fetch", async (url: string) => {
    downloads.push(String(url));
    return answer();
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("GET /api/resolve", () => {
  test("downloads a source once for five minutes, then again", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const first = await get("acme/once");
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe(
      "public, max-age=300, stale-while-revalidate=600",
    );
    const report = await first.json();
    expect(report.mode).toBe("pack");

    vi.setSystemTime(Date.now() + 299_000);
    const cached = await get("acme/once");
    expect(cached.headers.get("cache-control")).toBe(
      "public, max-age=1, stale-while-revalidate=600",
    );
    expect(await cached.json()).toEqual(report);
    expect(downloads).toHaveLength(1);

    vi.setSystemTime(Date.now() + 2000);
    const refreshed = await get("acme/once");
    expect(refreshed.status).toBe(200);
    expect(refreshed.headers.get("cache-control")).toBe(
      "public, max-age=300, stale-while-revalidate=600",
    );
    expect(downloads).toHaveLength(2);
  });

  test("requests that arrive together share one download", async () => {
    answer = async () => {
      await new Promise((done) => setTimeout(done, 50));
      return new Response(tarball.slice());
    };
    const answers = await Promise.all(Array.from({ length: 20 }, async () => get("acme/together")));
    expect(answers.map((r) => r.status)).toEqual(Array.from({ length: 20 }, () => 200));
    expect(downloads).toHaveLength(1);
  });

  test("two spellings of one source share an entry", async () => {
    await get("acme/spelled");
    await get("https://github.com/acme/spelled/");
    await get("github:acme/spelled.git");
    expect(downloads).toHaveLength(1);
  });

  test("another ref, folder or skill is another entry", async () => {
    const sources = [
      "acme/apart",
      "acme/apart@v1.0.0",
      "acme/apart#main",
      "acme/apart/skills",
      "acme/apart/skills/alpha",
      "acme/apart@alpha",
      "https://github.com/acme/apart/tree/main/skills",
      "acme/Apart",
    ];
    const reports = [];
    for (const source of sources) reports.push(await (await get(source)).json());
    expect(downloads).toHaveLength(sources.length);
    expect(new Set(reports.map((r) => r.source)).size).toBe(sources.length - 1);
    // `acme/apart` and `acme/apart@alpha` name the same folder, read for a different skill.
    expect(reports[5].source).toBe(reports[0].source);
  });

  test.each([
    ["GitHub answers 429", () => new Response("slow down", { status: 429 }), 500],
    ["GitHub answers 404", () => new Response("", { status: 404 }), 404],
    [
      "the download stops halfway",
      () => {
        const half = tarball.slice(0, tarball.length >> 1);
        return new Response(
          new ReadableStream({
            pull(controller) {
              if (half.length) controller.enqueue(half.slice());
              controller.error(new Error("connection reset"));
            },
          }),
        );
      },
      500,
    ],
    ["the archive is cut short", () => new Response(tarball.slice(0, tarball.length >> 1)), 500],
  ])("keeps nothing when %s", async (_name, broken, status) => {
    const source = `acme/broken-${status}-${_name.length}`;
    answer = broken;
    expect((await get(source)).status).toBe(status);
    expect((await get(source)).status).toBe(status);
    expect(downloads).toHaveLength(2);

    answer = () => new Response(tarball.slice());
    expect((await get(source)).status).toBe(200);
    expect(downloads).toHaveLength(3);
  });

  test("a rate-limited address gets no Report, stored or not", async () => {
    expect((await get("acme/limited")).status).toBe(200);
    limiter.requireRateLimit.mockRejectedValueOnce(
      Object.assign(new Error("Too many requests"), { status: 429 }),
    );
    expect((await get("acme/limited")).status).toBe(429);
    expect((await get("acme/limited")).status).toBe(200);
    expect(downloads).toHaveLength(1);
  });

  test("refuses a source it does not read before any download", async () => {
    expect((await get("../etc/passwd")).status).toBe(400);
    expect((await get("https://gitlab.com/acme/pack")).status).toBe(400);
    expect(downloads).toHaveLength(0);
  });
});
