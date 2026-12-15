import { definePackage } from "../../tsdown.shared.ts";

// `./locations` is its own entry so fleetrc bundles the agent locations table without the adapters.
// `./messages` is its own entry so the readers that hand over a message's text are in no build
// that imports the adapters: the CLI, the scan worker and the web never load it. `./sessions`,
// which hands over a transcript's steps and tool input and output, is kept apart the same way.
export default definePackage({
  entry: [
    "src/index.ts",
    "src/locations.ts",
    "src/codex-models.ts",
    "src/messages.ts",
    "src/sessions.ts",
    "src/workflows.ts",
  ],
});
