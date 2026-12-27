import { fileURLToPath } from "node:url";
import vue from "@vitejs/plugin-vue";
import { defineConfig } from "vite-plus";

// The ui project of the root config's tests (see ../../vite.config.ts), reading the contract from source.
export default defineConfig({
  plugins: [vue()],
  resolve: {
    alias: {
      "@loadsheet/schema/helpers": fileURLToPath(
        new URL("../schema/src/helpers.ts", import.meta.url),
      ),
      "@loadsheet/schema/report": fileURLToPath(
        new URL("../schema/src/report.ts", import.meta.url),
      ),
      "@loadsheet/schema": fileURLToPath(new URL("../schema/src/index.ts", import.meta.url)),
      "@loadsheet/core/pack": fileURLToPath(new URL("../core/src/pack.ts", import.meta.url)),
      "@loadsheet/core/queries": fileURLToPath(
        new URL("../core/src/queries-entry.ts", import.meta.url),
      ),
      "@loadsheet/core/report": fileURLToPath(
        new URL("../core/src/report-entry.ts", import.meta.url),
      ),
      "@loadsheet/core/setup": fileURLToPath(new URL("../core/src/setup.ts", import.meta.url)),
      "@loadsheet/core": fileURLToPath(new URL("../core/src/index.ts", import.meta.url)),
    },
  },
  test: { name: "ui", include: ["test/**/*.test.ts"] },
});
