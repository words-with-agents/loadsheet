import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { machineItems } from "@loadsheet/kit/node";
import type { Report } from "@loadsheet/schema";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { localSkills, MAX_FILES, readSkillFolder, readSkillMains } from "../src/skill-files.ts";

vi.mock("@loadsheet/kit/node", () => ({ machineItems: vi.fn(async () => []) }));
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof import("node:fs/promises")>();
  return { ...fs, readFile: vi.fn(fs.readFile) };
});

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "loadsheet-skills-"));
  vi.clearAllMocks();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("reuses a local scan's installed lines and checks fleet paths against this machine", async () => {
  const place = { home: root, cwd: root };
  const skill = { ref: { kind: "skill", name: "kit" }, scope: "user", path: "~/kit" };
  const report = {
    mode: "local",
    sheet: [{ lines: [skill, { ...skill, path: "~/other", scope: undefined }] }],
  } as unknown as Report;
  mkdirSync(join(root, "kit"));
  mkdirSync(join(root, "other"));
  const local = await localSkills(report, place);
  expect([...local.keys()]).toEqual(["~/kit"]);
  expect(await localSkills({ ...report, mode: "fleet" }, place, new Set(["~/kit"]))).toEqual(local);
  expect((await localSkills({ ...report, mode: "fleet" }, place, new Set())).size).toBe(0);
  expect(machineItems).not.toHaveBeenCalled();
  const fleet = await localSkills({ ...report, mode: "fleet" }, place);
  expect(machineItems).toHaveBeenCalledOnce();
  expect(fleet.size).toBe(0);
  expect(await readSkillFolder(fleet, "~/kit")).toBeUndefined();
});

it("reuses unchanged text and sees same-size edits even with the modification time restored", async () => {
  const file = join(root, "SKILL.md");
  const skills = new Map([["kit", { path: root, folder: true }]]);
  writeFileSync(file, "brew");
  utimesSync(file, 100, 100);
  const first = await readSkillMains(skills);
  expect(first).toEqual({ kit: "brew" });
  expect(await readSkillMains(skills, first)).toBe(first);
  expect(readFile).toHaveBeenCalledOnce();
  writeFileSync(file, "pour");
  utimesSync(file, 100, 100);
  const edited = await readSkillMains(skills, first);
  expect(edited).toEqual({ kit: "pour" });
  // Another request still has the old snapshot even though the file cache has been updated.
  expect(await readSkillMains(skills, first)).toEqual(edited);
  expect(readFile).toHaveBeenCalledTimes(2);
});

it("rechecks the main file and its link target before returning cached text", async () => {
  const dir = join(root, "kit");
  mkdirSync(dir);
  const main = join(dir, "SKILL.md");
  const skills = new Map([["kit", { path: dir, folder: true }]]);
  writeFileSync(join(dir, "inside"), "tea");
  writeFileSync(join(root, "private"), "secret");
  symlinkSync("inside", main);
  expect(await readSkillMains(skills)).toEqual({ kit: "tea" });
  rmSync(main);
  symlinkSync("../private", main);
  expect(await readSkillMains(skills)).toEqual({});
  rmSync(main);
  for (const replacement of [undefined, "x".repeat(256 * 1024 + 1), "bin\0ary"]) {
    writeFileSync(main, "fresh");
    expect(await readSkillMains(skills)).toEqual({ kit: "fresh" });
    if (replacement === undefined) rmSync(main);
    else writeFileSync(main, replacement);
    expect(await readSkillMains(skills)).toEqual({});
  }
});

it("charges cached and fresh flat files against the same 32 MiB in report order", async () => {
  const path = join(root, "flat.md");
  writeFileSync(path, "x".repeat(256 * 1024));
  const skills = new Map<string, { path: string; folder: boolean }>();
  for (let i = 0; i < 129; i++) skills.set(`flat-${i}`, { path, folder: false });
  const expected = [...skills.keys()].slice(0, 128);
  expect(Object.keys(await readSkillMains(skills))).toEqual(expected);
  expect(Object.keys(await readSkillMains(skills))).toEqual(expected);
});

it("keeps a linked folder in path order and counts only listed files after the cap", async () => {
  const skill = new Map([["kit", { path: root, folder: true }]]);
  const dir = join(root, "z");
  mkdirSync(dir);
  symlinkSync("z", join(root, "b"));
  writeFileSync(join(root, "a"), "first");
  for (let i = 0; i <= MAX_FILES; i++) writeFileSync(join(dir, String(i).padStart(3, "0")), "x");
  writeFileSync(join(root, "c"), "last");
  const folder = await readSkillFolder(skill, "kit");
  expect(folder?.files[0]).toEqual({ path: "a", size: 5, text: "first" });
  expect(folder?.files.at(-1)?.path).toBe("b/198");
  expect(folder?.more).toBe(3);
  expect(readFile).toHaveBeenCalledTimes(MAX_FILES);
});

it("charges text in path order across siblings and ignores links outside the skill", async () => {
  const path = join(root, "kit");
  mkdirSync(path);
  const local = new Map([["kit", { path, folder: true }]]);
  const source = join(root, "source");
  writeFileSync(source, "x".repeat(256 * 1024));
  for (let i = 129; i >= 0; i--) {
    const dir = join(path, String(i).padStart(3, "0"));
    mkdirSync(dir);
    linkSync(source, join(dir, "file"));
  }
  symlinkSync("..", join(path, "001", "loop"));
  symlinkSync("../source", join(path, "outside"));
  symlinkSync("..", join(path, "escape"));
  symlinkSync("129", join(path, "000-link"));
  const folder = await readSkillFolder(local, "kit");
  expect(folder?.files).toHaveLength(130);
  expect(folder?.files[1]?.path).toBe("000-link/file");
  expect(folder?.files[127]?.text?.length).toBe(256 * 1024);
  expect(folder?.files.slice(128)).toEqual([
    { path: "127/file", size: 256 * 1024 },
    { path: "128/file", size: 256 * 1024 },
  ]);
  expect(folder?.more).toBe(0);
  expect(readFile).toHaveBeenCalledTimes(128);
});
