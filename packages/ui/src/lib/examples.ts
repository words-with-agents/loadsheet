import { parseReport, type Report } from "@loadsheet/schema/report";
import example from "../../../../examples/report.example.json";
import packExample from "../../../../examples/report.pack.example.json";
import mattpocock from "../data/pack.mattpocock-skills.json";
import pstack from "../data/pack.pstack.json";
import type { Pack } from "./report";

let cachedExample: Report | undefined;

/** The example the landing page draws, whatever report is open; parsed lazily on first read. */
export function getExampleReport(): Report {
  return (cachedExample ??= parseReport(example));
}

/** The example the landing page draws, whatever report is open. */
// SAFETY: every Proxy trap delegates to getExampleReport(), which parses and validates the bundled example JSON as a Report.
export const exampleReport: Report = /*#__PURE__*/ new Proxy({} as Report, {
  get: (_, prop) => Reflect.get(getExampleReport(), prop),
  has: (_, prop) => Reflect.has(getExampleReport(), prop),
  ownKeys: () => Reflect.ownKeys(getExampleReport()),
  getOwnPropertyDescriptor: (_, prop) => Reflect.getOwnPropertyDescriptor(getExampleReport(), prop),
  getPrototypeOf: () => Reflect.getPrototypeOf(getExampleReport()),
});

export const BUNDLED_PACK_SLUGS = [
  "mattpocock/skills",
  "cursor/plugins/pstack",
  "northwind-ai/agent-skills",
] as const;

type BundledPackSlug = (typeof BUNDLED_PACK_SLUGS)[number];

const BUNDLED_RAW: Record<BundledPackSlug, { raw: unknown; title: string; by?: string }> = {
  "mattpocock/skills": { raw: mattpocock, title: "Matt Pocock's skills", by: "Matt Pocock" },
  "cursor/plugins/pstack": { raw: pstack, title: "pstack", by: "Lauren Tan" },
  "northwind-ai/agent-skills": { raw: packExample, title: "agent-skills" },
};

const cachedPacks = new Map<BundledPackSlug, Pack>();

/** Returns one bundled pack, parsing its JSON on first read. */
export function getBundledPack(slug: BundledPackSlug): Pack {
  let pack = cachedPacks.get(slug);
  if (!pack) {
    const { raw, title, by } = BUNDLED_RAW[slug];
    pack = by ? { report: parseReport(raw), title, by } : { report: parseReport(raw), title };
    cachedPacks.set(slug, pack);
  }
  return pack;
}

/** Returns a pack map containing lazy getters for the bundled packs plus any `extra` overrides. */
export function withBundledPacks(extra?: Record<string, Pack>): Record<string, Pack> {
  const packs: Record<string, Pack> = {};
  for (const slug of BUNDLED_PACK_SLUGS) {
    if (extra && Object.hasOwn(extra, slug)) continue;
    Object.defineProperty(packs, slug, {
      enumerable: true,
      configurable: true,
      get: () => getBundledPack(slug),
    });
  }
  if (extra) Object.assign(packs, extra);
  return packs;
}

/**
  Packs this page can show without a server. The two named ones were read from the repositories' own
  plugin manifests and SKILL.md files (names, descriptions and sizes), the way the pack checker will.
*/
export const bundledPacks: Readonly<Record<BundledPackSlug, Pack>> = /*#__PURE__*/ Object.freeze({
  get "mattpocock/skills"() {
    return getBundledPack("mattpocock/skills");
  },
  get "cursor/plugins/pstack"() {
    return getBundledPack("cursor/plugins/pstack");
  },
  get "northwind-ai/agent-skills"() {
    return getBundledPack("northwind-ai/agent-skills");
  },
});
