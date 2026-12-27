import { definePackage } from "../../tsdown.shared.ts";

// `./messages` is its own entry so the walk that hands over a message's text is in no chunk that
// `./node` loads: the scan, its worker and the CLI import `@loadsheet/kit/node` and never reach it.
export default definePackage({
  // Keep the host adapters out of bundles using only isRecord, once and sha256.
  outputOptions: {
    codeSplitting: { groups: [{ name: "tone", test: /[/\\]tone\.ts$/u }] },
  },
  entry: {
    index: "src/index.ts",
    primitives: "src/primitives.ts",
    files: "src/node/files.ts",
    node: "src/node/index.ts",
    github: "src/node/github.ts",
    messages: "src/node/messages.ts",
  },
});
