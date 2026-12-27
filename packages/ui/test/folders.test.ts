import { createSSRApp, effectScope, h, nextTick, ref } from "vue";
import { renderToString } from "vue/server-renderer";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import SkillFiles from "../src/components/SkillFiles.vue";
import { type Folder, folderSource, useOpenFolder, useSkillMains } from "../src/lib/folders";

const browse = (source: ReturnType<typeof folderSource>) =>
  renderToString(createSSRApp({ render: () => h(SkillFiles, { source }) }));

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
  await nextTick();
};

describe("a skill's folder on the Skills page", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("revalidates the skill index on page load", async () => {
    const fetch = vi.fn(async () => Response.json({ review: "Review it." }));
    vi.stubGlobal("fetch", fetch);
    const mains = useSkillMains();
    await settle();
    expect(fetch).toHaveBeenCalledWith("skill-files.json", { cache: "no-cache" });
    expect(mains.value).toEqual({ state: "ok", mains: { review: "Review it." } });
  });

  it("browses a folder with its texts, and notes what wasn't sent", () => {
    const folder: Folder = {
      files: [
        { path: "SKILL.md", size: 40, text: "---\nname: review\n---\nReview it." },
        { path: "refs/guide.md", size: 6, text: "Guide." },
        { path: "logo.png", size: 2048, binary: true },
        { path: "data.json", size: 400_000 },
      ],
      more: 3,
    };
    const s = folderSource("~/.claude/skills/review", folder, { name: "review", tokens: 42 });
    expect(s.first).toBe("SKILL.md");
    expect(s.skills).toEqual([{ dir: "", main: "SKILL.md", tokens: 42, long: false }]);
    expect(s.files.find((f) => f.path === "refs/guide.md")?.text).toBe("Guide.");
    // The CLI lists 200 files a folder; the browser says how many it left out.
    expect(s.more).toBe(3);
    // Every text came along: nothing to fetch, and no other place to read a file.
    expect(s.load).toBeUndefined();
    expect(s.away).toBeUndefined();
  });

  it("shows the main file's text at once, front matter apart, and no link to elsewhere", async () => {
    const folder: Folder = {
      files: [
        { path: "SKILL.md", size: 40, text: "---\nname: review\n---\nReview <it>." },
        { path: "logo.png", size: 2048, binary: true },
      ],
      more: 3,
    };
    const html = await browse(folderSource("~/s/review", folder, { name: "review", tokens: 42 }));
    expect(html).toContain('<span class="sk-fm">---\nname: review\n---\n</span>Review &lt;it&gt;.');
    expect(html).toContain("42 tokens every session");
    expect(html).toContain("2+");
    expect(html).not.toContain("GitHub");
    const bin = await browse(
      folderSource("~/s/logo", { files: [folder.files[1]!], more: 0 }, { name: "logo", tokens: 0 }),
    );
    expect(bin).toContain("Not a text file.");
    expect(bin).not.toContain("href=");
  });

  it("opens a flat skill's one file as its main file", () => {
    const folder: Folder = { files: [{ path: "deploy.md", size: 9, text: "Deploy it" }], more: 0 };
    const s = folderSource("~/.codex/prompts/deploy.md", folder, { name: "deploy", tokens: 0 });
    expect(s.first).toBe("deploy.md");
    expect(s.skills[0]?.main).toBe("deploy.md");
    expect(s.more).toBe(0);
  });

  it("asks once per opening, settles a failure, and asks again when the row opens again", async () => {
    const fetch = vi.fn(async () => new Response("no", { status: 404 }));
    vi.stubGlobal("fetch", fetch);
    const path = ref<string | undefined>("~/.claude/skills/gone");
    const ready = ref(false);
    const scope = effectScope();
    const state = scope.run(() => useOpenFolder(path, ready))!;
    expect(state.value).toBeUndefined();
    ready.value = true;
    await settle();
    expect(state.value).toEqual({ state: "gone" });
    await settle();
    expect(fetch).toHaveBeenCalledTimes(1);

    path.value = undefined;
    await settle();
    path.value = "~/.claude/skills/gone";
    await settle();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(state.value).toEqual({ state: "gone" });
    scope.stop();
  });

  it("keeps a folder it read when its row opens again", async () => {
    const folder: Folder = { files: [{ path: "SKILL.md", size: 2, text: "Hi" }], more: 0 };
    const fetch = vi.fn(
      async () => new Response(JSON.stringify(folder), { headers: { "content-type": "json" } }),
    );
    vi.stubGlobal("fetch", fetch);
    const path = ref<string | undefined>("~/.claude/skills/here");
    const scope = effectScope();
    const state = scope.run(() => useOpenFolder(path, ref(true)))!;
    await settle();
    expect(fetch).toHaveBeenCalledWith(expect.stringContaining("skill-files.json?path="), {
      cache: "no-store",
    });
    expect(state.value).toEqual({ state: "ok", folder });
    path.value = undefined;
    await settle();
    path.value = "~/.claude/skills/here";
    await settle();
    expect(fetch).toHaveBeenCalledTimes(1);
    scope.stop();
  });
});
