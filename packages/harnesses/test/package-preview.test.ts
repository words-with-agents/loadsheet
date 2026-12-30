import { readFileSync } from "node:fs";
import { parse } from "tinyaml";
import { expect, it } from "vite-plus/test";

it("keeps package previews for mixed PRs, package READMEs and release pushes", () => {
  const workflow = new URL("../../../.github/workflows/pkg-pr-new.yml", import.meta.url);
  expect(parse(readFileSync(workflow, "utf8"))).toMatchObject({
    on: {
      pull_request: { "paths-ignore": ["docs/STRUCTURE.md", "docs/agent-prompt.md"] },
      push: { branches: ["main", "release/v*"] },
    },
  });
});
