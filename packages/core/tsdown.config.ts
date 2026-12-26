import { definePackage } from "../../tsdown.shared.ts";

export default definePackage({
  entry: { index: "src/index.ts", doctor: "src/doctor.ts", setup: "src/setup.ts" },
});
