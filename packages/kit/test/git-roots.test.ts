import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vite-plus/test";
import type { Harness, Place } from "../src/index.ts";
import { machineItems } from "../src/node/scan.ts";

const withGitRoots = async (input: Place) => {
  let seen: Place | undefined;
  const harness: Harness = {
    id: "roots",
    signals: {
      listing: "none",
      modelUse: "none",
      userUse: "none",
      instructions: "none",
      mcp: "none",
      tokens: "none",
      usage: "none",
      cacheTtl: "none",
      turns: "none",
      hours: "none",
      tools: "none",
      limits: "none",
    },
    inventory: async () => [],
    machine: {
      home: (place) => place.home,
      sources: (place) => {
        seen = place;
        return [];
      },
      inventory: async () => [],
    },
  };
  await machineItems([harness], input);
  return seen;
};

const home = realpathSync(mkdtempSync(join(tmpdir(), "loadsheet-roots-")));
const main = join(home, "main");
const place = (cwd: string) => ({ home, cwd, env: {} });
beforeAll(() => {
  execFileSync("git", ["init", "-q", main]);
});
afterAll(() => rmSync(home, { recursive: true, force: true }));

it("finds the main checkout from its root and a linked subdirectory", async () => {
  const sub = join(main, "packages/kit");
  mkdirSync(sub, { recursive: true });
  const link = join(home, "link");
  symlinkSync(sub, link, "junction");
  for (const cwd of [main, sub, link]) {
    expect(await withGitRoots(place(cwd))).toEqual({
      ...place(cwd),
      gitWorktree: main,
      gitMainWorktree: main,
    });
  }
});

it("resolves relative gitdir and commondir pointers from their respective folders", async () => {
  const checkout = join(home, "checkout");
  const meta = join(main, ".git/worktrees/checkout");
  mkdirSync(meta, { recursive: true });
  mkdirSync(join(checkout, "src"), { recursive: true });
  writeFileSync(join(checkout, ".git"), "gitdir: ../main/.git/worktrees/checkout\n");
  writeFileSync(join(meta, "HEAD"), "ref: refs/heads/topic\n");
  writeFileSync(join(meta, "commondir"), "../..\n");
  expect(await withGitRoots(place(join(checkout, "src")))).toMatchObject({
    gitWorktree: checkout,
    gitMainWorktree: main,
  });
});

it("ignores non-repositories and incomplete .git directories", async () => {
  const cwd = join(home, "plain");
  mkdirSync(cwd);
  expect(await withGitRoots(place(cwd))).toEqual(place(cwd));
  mkdirSync(join(cwd, ".git"));
  expect(await withGitRoots(place(cwd))).toEqual(place(cwd));
});

it("lets Git resolve an explicit GIT_DIR", async () => {
  const cwd = join(home, "override");
  mkdirSync(cwd);
  execFileSync("git", ["init", "-q", join(home, "separate")]);
  const env = { GIT_DIR: join(home, "separate/.git") };
  expect(await withGitRoots({ ...place(cwd), env })).toMatchObject({
    gitWorktree: cwd,
    gitMainWorktree: join(home, "separate"),
  });
});
