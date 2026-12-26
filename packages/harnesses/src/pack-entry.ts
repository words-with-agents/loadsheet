import type { Files, Harness } from "@loadsheet/kit";
import { claudeCodeDescription, claudeCodeEntryChars } from "./claude-code-listing.ts";
import { packInventory } from "./pack.ts";

/** The pack part of Claude Code, without the machine and transcript readers. */
export const claudeCode = {
  id: "claude-code",
  inventory: (files: Files) =>
    packInventory(files, {
      harness: "claude-code",
      description: claudeCodeDescription,
      listedChars: claudeCodeEntryChars,
    }),
};

/** Only these inventories can skip retaining unrelated files from a downloaded archive. */
export const builtinInventories = new WeakSet<Harness["inventory"]>([claudeCode.inventory]);
