import { cpSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { PROMPT_DOC } from "@loadsheet/core";
import { claudeCode, harnesses } from "@loadsheet/harnesses";
import { RULES } from "@loadsheet/schema";
import { definePackage } from "../../tsdown.shared.ts";
import pkg from "./package.json" with { type: "json" };
import { formatUsage } from "./src/help.ts";

const from = fileURLToPath(new URL("../../apps/page/dist/", import.meta.url));
const to = fileURLToPath(new URL("dist/web/", import.meta.url));

const helpText = formatUsage({
  version: pkg.version,
  harnessIds: harnesses.map((h) => h.id).join(", "),
  defaultHarness: claudeCode.id,
  rules: RULES.join(", "),
  promptDoc: PROMPT_DOC,
});

// The CLI ships no types: nothing imports it.
export default definePackage({
  entry: { cli: "src/cli.ts", "scan-worker": "src/scan-worker.ts" },
  platform: "node",
  dts: false,
  define: {
    __LOADSHEET_HELP__: JSON.stringify(helpText),
  },
  hooks: {
    // The web UI's build, when there is one, goes into dist/web, where `loadsheet build` and
    // `loadsheet --ui` read it. Without apps/page/dist this build of loadsheet has no web UI.
    "build:done"() {
      if (!existsSync(`${from}index.html`)) return;
      cpSync(from, to, { recursive: true, filter: (path) => !path.startsWith(`${from}schema`) });
      console.log("Copied apps/page/dist to dist/web");
    },
  },
});
