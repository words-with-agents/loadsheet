import { definePackage } from "../../tsdown.shared.ts";

export default definePackage({
  entry: {
    index: "src/index.ts",
    doctor: "src/doctor.ts",
    pack: "src/pack.ts",
    queries: "src/queries-entry.ts",
    report: "src/report-entry.ts",
    setup: "src/setup.ts",
    text: "src/text.ts",
  },
});
