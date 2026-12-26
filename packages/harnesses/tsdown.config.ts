import { resolve } from "node:path";
import { definePackage } from "../../tsdown.shared.ts";

// `./messages` is its own entry so the readers that hand over a message's text are in no build
// that imports the adapters: the CLI, the scan worker and the web never load it. `./sessions`,
// which hands over a transcript's steps and tool input and output, is kept apart the same way.
export default definePackage({
  entry: [
    "src/index.ts",
    "src/codex-models.ts",
    "src/messages.ts",
    "src/pack-entry.ts",
    "src/sessions.ts",
    "src/workflows.ts",
  ],
  // The pack only uses the path helpers. Let the bundler drop the agent location tables.
  deps: { alwaysBundle: ["whohosts/paths"] },
  // Register the full adapters when the main entry loads. The pack entry never imports them.
  plugins: [
    {
      name: "builtin-pack-inventories",
      transform(code, id) {
        if (resolve(id) !== resolve(import.meta.dirname, "src/index.ts")) return;
        return `${code}
        import { builtinInventories } from "./pack-entry.ts";
        for (const harness of harnesses) builtinInventories.add(harness.inventory);`;
      },
    },
  ],
});
