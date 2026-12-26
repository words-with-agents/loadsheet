// loadsheet's views and the parts they are made of. The host installs `createLoadsheet()`, registers the routes
// `home`, `report` (with `fixes`, `usage`, `activity` and `my-skills`), `wrapped`, and `pack` (a `slug` of one segment per folder), and puts `class="ui-sdk loadsheet"`
// on the element that holds them, with `@loadsheet/ui/styles.css` loaded. A host that serves the skill pack reviews
// registers `skills`, `skill-pack` (a `slug` like `pack`) and `skill-compare` (a `job`), and the header links to them.
export { default as Landing } from "./views/Landing.vue";
export { default as ReportShell } from "./views/ReportShell.vue";
export { default as Report } from "./views/Report.vue";
export { default as Fixes } from "./views/Fixes.vue";
export { default as Usage } from "./views/Usage.vue";
export { default as Activity } from "./views/Activity.vue";
export { default as MySkills } from "./views/MySkills.vue";
export { default as Wrapped } from "./views/Wrapped.vue";
export { default as Pack } from "./views/Pack.vue";
export { default as NotFound } from "./views/NotFound.vue";
export { default as Skills } from "./views/Skills.vue";
export { default as SkillPack } from "./views/SkillPack.vue";
export { default as SkillCompare } from "./views/SkillCompare.vue";
export { default as Overlays } from "./components/Overlays.vue";
export { default as StateBox } from "./components/StateBox.vue";
export { cliHome, createLoadsheet, inlinedReport } from "./lib/state";
export { bundledPacks, exampleReport } from "./lib/examples";
export { type PackError } from "./lib/report";
export { type SkillCatalog, type SkillFiles, packTotals } from "./lib/skills";
