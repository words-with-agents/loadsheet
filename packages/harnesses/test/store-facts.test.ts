import { expect, it } from "vite-plus/test";
import { instantOf } from "../src/store-facts.ts";

it("reads an instant's day and hour as a Date does", () => {
  const values = [
    0,
    -1,
    -0.5,
    0.5,
    86_399_999.9,
    86_400_000,
    -86_400_001,
    8.64e15,
    -8.64e15,
    1_798_243_199_999n,
    "2026-12-25T23:59:59.999Z",
    "2026-12-26T00:30:00+02:00",
    "1969-12-31T23:59:59.123456789Z",
  ];
  for (const value of values) {
    const ms = typeof value === "string" ? Date.parse(value) : Number(value);
    const date = new Date(ms);
    const day = date.toISOString().slice(0, 10);
    expect(instantOf(value)).toEqual({ ms, day, hour: date.getUTCHours() });
  }
  for (const value of [8.64e15 + 1, Number.NaN, Infinity, "soon", "", null])
    expect(instantOf(value)).toBeUndefined();
});
