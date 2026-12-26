import { expect, it } from "vite-plus/test";
import { instantOf, projectOfCwd } from "../src/store-facts.ts";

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

it("agrees with Date.parse at leap days, offsets, midnight and malformed times", () => {
  for (const value of [
    "0000-02-29",
    "0099-12-31",
    "2024-02-29",
    "2025-02-29",
    "2025-02-29T22:13:59.999Z",
    "2024-02-29T23:59:59.999Z",
    "1900-02-29T01:02:03.004Z",
    "2024-02-29T24:00:00.000Z",
    "2024-02-29T24:00:00.001Z",
    "2024-02-29T00:00:00.001+05:30",
    "2024-02-29T23:59:59.123456789-08:00",
    "2024-13-01",
    "2024-01-00",
    "2024-02-29T13:64:05.001Z",
    "2024-02-29T23:59:60.999Z",
    "2024-02-29T12:x0:00.020Z",
    "2026-12-25T23:59:59Z",
    "2026-12-25T23:59:59.Z",
    "2026-12-25T23:59:59.5Z",
    "2026-12-25T23:59:59.52Z",
    "2026-12-25T23:59:59.5234Z",
    "2026-12-25T23:59:59.523456Z",
    "2026-12-25T23:59:59.523456789Z",
    "2026-12-25T23:59:59.5234567891Z",
    "2026-12-25T23:59:59.523x56Z",
    "2024-02-29T/:00:00Z",
    "2024-02-29T12:/:00Z",
    "1969-12-31T23:59:59Z",
    "1969-12-31T23:59:59.1Z",
  ]) {
    const ms = Date.parse(value.replace(/(\.\d{3})\d+/u, "$1"));
    const date = new Date(ms);
    expect(instantOf(value), value).toEqual(
      Number.isNaN(ms)
        ? undefined
        : {
            ms,
            day: date.toISOString().slice(0, 10),
            hour: date.getUTCHours(),
          },
    );
  }
});

it("redacts interleaved folders for the current home even after eviction", () => {
  const home = "/home/a";
  for (const i of [1, 2, 1]) expect(projectOfCwd(home + "/p" + i, { home })).toBe("~/p" + i);
  for (let i = 0; i < 4100; i++) projectOfCwd(home + "/repo" + i, { home });
  expect(projectOfCwd(home + "/p1", { home })).toBe("~/p1");
  expect(projectOfCwd(home + "/p1", { home: "/home/b" })).toBe("unknown");
  expect(projectOfCwd(home + "/p1", { home })).toBe("~/p1");
});
