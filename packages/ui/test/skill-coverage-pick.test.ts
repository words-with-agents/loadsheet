// @vitest-environment happy-dom
import type { Coverage, Line, Sheet, Usage } from "@loadsheet/schema";
import { createApp, h, nextTick } from "vue";
import { expect, it } from "vite-plus/test";
import SkillCoverage from "../src/components/SkillCoverage.vue";

function makeData(numSkills: number, numProjects: number) {
  const projects = Array.from({ length: numProjects }, (_, p) => `o/p${p}`);
  const skills = Array.from({ length: numSkills }, (_, s) => `skill:s${s}`);
  const usage: Usage = {
    sessions: projects.map((project) => ({
      day: "2026-11-20",
      harness: "codex",
      via: "cli",
      project,
      thread: "main",
      sessions: 5,
      compacted: 0,
      compactions: 0,
      manualCompactions: 0,
    })),
    tokens: [],
    skills: skills.flatMap((item, si) =>
      projects.slice(0, si < 2 ? 1 : numProjects).map((project, pi) => ({
        day: "2026-11-20",
        harness: "codex",
        via: "cli",
        project,
        thread: "main",
        item,
        calls: 1 + ((si + pi) % 5),
      })),
    ),
  };
  const lines: Line[] = skills.map((item) => ({
    item,
    ref: { kind: "skill", name: item.slice(6) },
    scope: "user",
    machines: ["m"],
    chars: { listed: 400, body: 0 },
    tokens: { value: 100, basis: "estimated" },
    exposure: { sessions: 10, share: 1, bare: 0 },
    use: { byModel: 1, byUser: 0 },
  }));
  const sheets = [{ harness: "codex", sessions: 10, lines } as unknown as Sheet];
  const readings = [
    { machine: "m", harness: "codex", signals: { modelUse: "exact" } } as unknown as Coverage,
  ];
  return { usage, sheets, readings };
}

it("dims unselected rows via tbody/tr classes and skips patching untouched rows on pick", async () => {
  const { usage, sheets, readings } = makeData(16, 5);
  const host = document.createElement("div");
  document.body.append(host);
  const app = createApp({
    render: () =>
      h(SkillCoverage, {
        usage,
        sheets,
        harness: null,
        readings,
        partial: false,
        span: "in the last 30 days",
      }),
  });
  app.mount(host);
  try {
    await nextTick();
    const tbody = host.querySelector<HTMLTableSectionElement>(".cv-g tbody")!;
    const rows = [...tbody.querySelectorAll<HTMLTableRowElement>("tr[data-skill]")];
    expect(rows).toHaveLength(12);
    expect(tbody.classList.contains("cv-has-pick")).toBe(false);

    // Pick row 0: tbody gets cv-has-pick, row 0 gets cv-picked, untouched rows do not mutate.
    const untouchedRow = rows[4]!;
    const observer = new MutationObserver(() => {});
    observer.observe(untouchedRow, {
      attributes: true,
      childList: true,
      subtree: true,
      characterData: true,
    });

    rows[0]!
      .querySelector<HTMLButtonElement>("th.cv-nm button")!
      .dispatchEvent(new MouseEvent("click"));
    await nextTick();
    expect(tbody.classList.contains("cv-has-pick")).toBe(true);
    expect(rows[0]!.classList.contains("cv-picked")).toBe(true);
    expect(rows[1]!.classList.contains("cv-picked")).toBe(false);
    expect(observer.takeRecords()).toHaveLength(0);

    // Switch pick to row 1: row 0 unpicks, row 1 picks, untouched row still has 0 mutations.
    rows[1]!
      .querySelector<HTMLButtonElement>("th.cv-nm button")!
      .dispatchEvent(new MouseEvent("click"));
    await nextTick();
    expect(rows[0]!.classList.contains("cv-picked")).toBe(false);
    expect(rows[1]!.classList.contains("cv-picked")).toBe(true);
    expect(observer.takeRecords()).toHaveLength(0);
    observer.disconnect();

    // Selecting a column highlights the intersection cell and dims other columns.
    const colBtn = host.querySelector<HTMLButtonElement>(".cv-hd button")!;
    colBtn.dispatchEvent(new MouseEvent("click"));
    await nextTick();
    expect(rows[1]!.querySelectorAll("td.cv-x i.sel")).toHaveLength(1);
    expect(tbody.classList.contains("cv-has-col")).toBe(true);
    expect(tbody.querySelectorAll('td.cv-col-on[data-project="o/p0"]')).toHaveLength(12);
    host.querySelector<HTMLButtonElement>(".cv-g .more-b")!.click();
    await nextTick();
    expect(tbody.querySelectorAll("td.cv-col-on")).toHaveLength(16);
    expect(tbody.querySelector("td.cv-col-on i")!.className).toMatch(/^l(32|50|72|100)$/);

    expect(
      tbody
        .querySelector('tr[data-skill="skill:s0"] [data-project="o/p0"]')!
        .getAttribute("aria-label"),
    ).toBe("o/p0: 1 call");
    const empty = tbody.querySelector('tr[data-skill="skill:s0"] [data-project="o/p1"]')!;
    expect(empty.getAttribute("aria-label")).toBe("o/p1: 0 calls");
    expect(empty.children).toHaveLength(1);
    expect(host.querySelector(".cv-read")!.textContent).toContain("o/p0");

    const next = host.querySelector<HTMLButtonElement>('.cv-hd button[aria-label="o/p1"]')!;
    next.click();
    await nextTick();
    expect(tbody.querySelectorAll("td.cv-col-on")).toHaveLength(16);
    expect(rows[1]!.querySelector("td.cv-col-on i.sel")).toBeTruthy();
    expect(empty.classList.contains("cv-col-on")).toBe(true);
    next.click();
    await nextTick();
    expect(tbody.classList.contains("cv-has-col")).toBe(false);
    expect(tbody.querySelectorAll(".cv-col-on, i.sel")).toHaveLength(0);

    // Unpicking row 1 clears cv-has-pick.
    rows[1]!
      .querySelector<HTMLButtonElement>("th.cv-nm button")!
      .dispatchEvent(new MouseEvent("click"));
    await nextTick();
    expect(tbody.classList.contains("cv-has-pick")).toBe(false);
  } finally {
    app.unmount();
    host.remove();
  }
});
