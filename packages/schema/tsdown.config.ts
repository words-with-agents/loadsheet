import { definePackage } from "../../tsdown.shared.ts";
import { defaultConfig } from "./src/index.ts";

export default definePackage({
  entry: ["src/index.ts", "src/defaults.ts", "src/helpers.ts", "src/report.ts"],
  define: { __DEFAULT_CONFIG__: JSON.stringify(defaultConfig) },
});
