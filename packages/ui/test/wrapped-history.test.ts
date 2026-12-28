// @vitest-environment happy-dom
import { createApp, h, nextTick } from "vue";
import { RouterView, createMemoryHistory, createRouter } from "vue-router";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { WrappedOptions } from "../src/lib/wrapped/story";
import { Wrapped, createLoadsheet, exampleReport } from "../src/index";

// The story itself needs a real browser; a stand-in keeps the slide it is on and reports moves the way it does.
const story = vi.hoisted(() => ({
  slide: 0,
  sharing: false,
  next: () => {},
  prev: () => {},
  openShare: () => {},
  closeShare: () => {},
}));
vi.mock("../src/lib/wrapped/story", () => ({
  mountWrapped: (_host: HTMLElement, _data: unknown, opt: WrappedOptions) => {
    story.sharing = opt.share ?? false;
    story.openShare = () => {
      opt.onShare?.();
      story.sharing = true;
    };
    story.closeShare = () => {
      if (!story.sharing) return;
      story.sharing = false;
      opt.onShareClose?.();
    };
    const go = (n: number) => {
      if (n === story.slide) return;
      story.slide = n;
      opt.onSlide?.(n);
    };
    story.next = () => go(story.slide + 1);
    story.prev = () => go(story.slide - 1);
    go(opt.slide ?? 1);
    return {
      api: {
        go,
        next: () => go(story.slide + 1),
        prev: () => go(story.slide - 1),
        get slide() {
          return story.slide;
        },
      },
      openShare: (open: boolean) => {
        if (open) story.sharing = true;
        else story.closeShare();
      },
      destroy: () => {},
    };
  },
}));

const settle = async () => {
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await nextTick();
  }
};

let unmount = () => {};
afterEach(() => unmount());

async function mount(url: string) {
  story.slide = 0;
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", name: "home", component: { render: () => null } },
      { path: "/report/usage", name: "usage", component: { render: () => null } },
      { path: "/wrapped", name: "wrapped", component: Wrapped },
    ],
  });
  await router.push("/");
  await router.push(url);
  const el = document.createElement("div");
  document.body.append(el);
  const app = createApp({ render: () => h(RouterView) })
    .use(
      createLoadsheet({ report: { ...exampleReport }, shareBase: () => "https://loadsheet.dev/" }),
    )
    .use(router);
  app.mount(el);
  unmount = () => {
    app.unmount();
    el.remove();
  };
  // The view imports the story before it mounts it, which can take longer than any fixed wait.
  await vi.waitFor(() => expect(story.slide).toBeGreaterThan(0), { timeout: 20_000 });
  await settle();
  const slideInUrl = () => router.currentRoute.value.query.slide;
  return { router, slideInUrl };
}

// Longer than the wait for the story in `mount`, so a slow import fails there and not in the next test.
describe("Wrapped and the browser's history", { timeout: 30_000 }, () => {
  it("gives each slide the reader steps to its own entry, so Back and Forward walk the slides", async () => {
    const { router, slideInUrl } = await mount("/wrapped");
    expect(slideInUrl()).toBe("1");

    story.next();
    await settle();
    story.next();
    await settle();
    expect(slideInUrl()).toBe("3");

    router.back();
    await settle();
    expect(slideInUrl()).toBe("2");
    expect(story.slide).toBe(2);

    router.back();
    await settle();
    expect(slideInUrl()).toBe("1");
    expect(story.slide).toBe(1);

    router.forward();
    await settle();
    expect(story.slide).toBe(2);

    // Back once more leaves Wrapped for the page before it, not a slide behind
    router.back();
    await settle();
    router.back();
    await settle();
    expect(router.currentRoute.value.name).toBe("home");
  });

  it("starts on the slide the address names, without an extra entry", async () => {
    const { router, slideInUrl } = await mount("/wrapped?slide=4");
    expect(story.slide).toBe(4);
    expect(slideInUrl()).toBe("4");
    router.back();
    await settle();
    expect(router.currentRoute.value.name).toBe("home");
  });

  it("keeps intermediate entries when moves overlap, including a return to the current URL", async () => {
    const { router, slideInUrl } = await mount("/wrapped");
    story.next();
    story.next();
    await settle();
    expect(slideInUrl()).toBe("3");

    story.prev();
    story.next();
    await settle();
    expect(slideInUrl()).toBe("3");
    expect(story.slide).toBe(3);

    router.back();
    await settle();
    expect(slideInUrl()).toBe("2");
    expect(story.slide).toBe(2);

    router.back();
    await settle();
    expect(slideInUrl()).toBe("3");
    router.back();
    await settle();
    expect(slideInUrl()).toBe("2");
  });

  it("closes Share on Back and does not leave a duplicate slide when dismissed after Forward", async () => {
    const { router, slideInUrl } = await mount("/wrapped");
    story.next();
    await settle();
    story.openShare();
    await settle();
    expect(router.currentRoute.value.hash).toBe("#share");

    router.back();
    await settle();
    expect(story.sharing).toBe(false);
    expect(slideInUrl()).toBe("2");

    router.forward();
    await settle();
    expect(story.sharing).toBe(true);
    story.closeShare();
    await settle();
    expect(router.currentRoute.value.hash).toBe("");
    expect(slideInUrl()).toBe("2");

    router.back();
    await settle();
    expect(slideInUrl()).toBe("1");
    expect(story.slide).toBe(1);
  });

  it("dismisses a direct Share link without leaving Wrapped", async () => {
    const { router, slideInUrl } = await mount("/wrapped?slide=2#share");
    expect(story.sharing).toBe(true);
    story.closeShare();
    await settle();
    expect(router.currentRoute.value.hash).toBe("");
    expect(slideInUrl()).toBe("2");

    router.back();
    await settle();
    expect(router.currentRoute.value.name).toBe("home");
  });

  it("keeps a slide step taken immediately after dismissing Share", async () => {
    const { router, slideInUrl } = await mount("/wrapped");
    story.openShare();
    story.closeShare();
    story.next();
    await settle();
    expect(story.sharing).toBe(false);
    expect(story.slide).toBe(2);
    expect(slideInUrl()).toBe("2");

    router.back();
    await settle();
    expect(slideInUrl()).toBe("1");
    expect(router.currentRoute.value.hash).toBe("");
  });

  it("follows an address it is sent to", async () => {
    const { router, slideInUrl } = await mount("/wrapped");
    await router.push({ name: "wrapped", query: { slide: "5" } });
    await settle();
    expect(story.slide).toBe(5);
    expect(slideInUrl()).toBe("5");
  });
});
