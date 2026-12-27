import { expect, it } from "vite-plus/test";
import { fmt } from "../src/lib/format";

it("groups rounded counts like an English (US) locale, including signed zero and exponential notation", () => {
  for (const n of [
    0,
    0.1,
    0.5,
    999,
    999.5,
    1000,
    1234567.89,
    Number.MAX_SAFE_INTEGER,
    1e20,
    1e21,
    1.2345678901234567e30,
    Number.MAX_VALUE,
    Infinity,
    NaN,
  ]) {
    for (const value of [n, -n]) expect(fmt(value)).toBe(Math.round(value).toLocaleString("en-US"));
  }
});
