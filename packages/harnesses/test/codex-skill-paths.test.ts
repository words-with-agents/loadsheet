import { expect, it } from "vite-plus/test";
import { expandBraces, skillReadPaths } from "../src/codex-transcripts/listing.ts";

const path = "café/SKILL.md";
const filler = "const value = 123; ".repeat(5500);

it("bounds the whole brace product and preserves expansion order", () => {
  for (const count of [9, 16, 25, 1000]) {
    const input = "{a,b}".repeat(count) + "/SKILL.md";
    expect(expandBraces(input)).toEqual([input]);
  }
  expect(expandBraces("{a,b}".repeat(8))).toHaveLength(256);
  expect(expandBraces("{a,b}/{1,2}")).toEqual(["a/1", "a/2", "b/1", "b/2"]);
});

it("recognizes reads around long commands and keeps shell quoting and redirects intact", () => {
  const read = "cat " + path;
  for (const command of [
    filler + read,
    read + "; " + filler,
    filler + "/bin/cat <" + path,
    "c'a't " + path,
    "c\\at " + path,
    "bash -lc '" + read + "'",
    "echo x >&2; " + read,
  ])
    expect(skillReadPaths(command)).toEqual([path]);
  for (const command of [
    "grep " + path + " x".repeat(50000),
    filler + "# " + read,
    "printf '" + filler + read + "'",
    "cat <<EOF\n" + filler + read + "\nEOF",
  ])
    expect(skillReadPaths(command)).toEqual([]);
});

it("limits code-mode reads to actual shell calls, including nested calls", () => {
  const call = 'tools.exec_command({ cmd: "cat ' + path + '" })';
  const hidden = ["// " + call + "\n", "/* " + call + " */", "'" + call + "'", "$" + call];
  for (const fake of hidden) expect(skillReadPaths(filler + fake)).toEqual([]);
  expect(
    skillReadPaths(
      call +
        ";" +
        filler +
        hidden.join(";\n") +
        ";tools.shell({other:" +
        call +
        ", command:'head " +
        path +
        "'})",
    ),
  ).toEqual([path, path, path]);
});
