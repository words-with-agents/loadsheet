import { describe, expect, it } from "vite-plus/test";
import { readSkillMd } from "../src/index.ts";
import { splitFrontmatter } from "../src/skill-md.ts";

describe("readSkillMd", () => {
  it("reads name, description, when_to_use and the body size", () => {
    const body = "\n# Title\n\nText.\n";
    expect(
      readSkillMd(
        `---\nname: tidy\ndescription: Tidies things.\nwhen_to_use: When it is messy.\n---\n${body}`,
      ),
    ).toEqual({
      name: "tidy",
      description: "Tidies things.",
      whenToUse: "When it is messy.",
      firstLine: "# Title",
      disableModelInvocation: false,
      bodyChars: body.length,
    });
  });

  it("marks a frontmatter only the quoting retry parses lenient, and one nothing parses invalid", () => {
    const lenient = readSkillMd("---\nname: x\ndescription: Use when a: b\n---\nBody\n");
    expect(lenient).toMatchObject({ description: "Use when a: b", frontmatter: "lenient" });
    const invalid = readSkillMd(
      "---\nname: x\ndescription: [Use when\n  bad: : indent\n---\nBody\n",
    );
    expect(invalid).toEqual({
      firstLine: "Body",
      disableModelInvocation: false,
      bodyChars: 5,
      frontmatter: "invalid",
    });
    expect(readSkillMd('---\nname: x\ndescription: "Use when a: b"\n---\n')).not.toHaveProperty(
      "frontmatter",
    );
    expect(readSkillMd("---\n# a comment\n---\nBody\n")).not.toHaveProperty("frontmatter");
  });

  it("treats a file without frontmatter as all body", () => {
    expect(readSkillMd("\n  # Just text\nMore\n")).toEqual({
      firstLine: "# Just text",
      disableModelInvocation: false,
      bodyChars: 20,
    });
  });

  it("folds a multi-line description", () => {
    const skill = readSkillMd(
      "---\nname: x\ndescription: >-\n  First line\n  second line.\n---\nb",
    );
    expect(skill.description).toBe("First line second line.");
    expect(skill.bodyChars).toBe(1);
  });

  it("reads a quoted description with escapes and colons", () => {
    const skill = readSkillMd(
      '---\nname: x\ndescription: "Use for \\"how\\": walkthroughs"\n---\n',
    );
    expect(skill.description).toBe('Use for "how": walkthroughs');
    expect(skill.bodyChars).toBe(0);
  });

  it("reads CRLF files the same as LF, and counts the body in LF", () => {
    const lf =
      "---\nname: x\ndescription: D\ndisable-model-invocation: true\n---\nline 1\nline 2\n";
    expect(readSkillMd(lf.replaceAll("\n", "\r\n"))).toEqual(readSkillMd(lf));
    expect(readSkillMd(lf)).toMatchObject({ disableModelInvocation: true, bodyChars: 14 });
  });

  it("reads an unquoted description that holds ': ' whole, as Claude Code and Codex do", () => {
    const description =
      "Use when a page needs review: it checks links, images and headings in every docs page.";
    const skill = readSkillMd(
      `---\nname: review\ndescription: ${description}\nwhen_to_use: Before a release: always.\n---\n# Review the docs\n`,
    );
    expect(skill).toMatchObject({
      name: "review",
      description,
      whenToUse: "Before a release: always.",
    });
  });

  it("preserves YAML comment boundaries when repairing plain values", () => {
    expect(
      readSkillMd(
        [
          "---",
          "name: review # Owner: docs",
          "description: Check one thing: links. # Local notes",
          "when_to_use: C# docs: before release.\t# Timing: optional",
          "disable-model-invocation: true # Scope: manual",
          "---",
          "",
        ].join("\n"),
      ),
    ).toMatchObject({
      name: "review",
      description: "Check one thing: links.",
      whenToUse: "C# docs: before release.",
      disableModelInvocation: true,
    });
  });

  it("ignores frontmatter that is not valid YAML", () => {
    expect(readSkillMd("---\nname: [unclosed\n---\nbody")).toEqual({
      firstLine: "body",
      disableModelInvocation: false,
      bodyChars: 4,
      frontmatter: "invalid",
    });
  });

  it("treats an unclosed frontmatter block as body", () => {
    expect(readSkillMd("---\nname: x\n").name).toBeUndefined();
  });

  it("matches clean LF, BOM, CRLF and bare CR identically", () => {
    const lf = "---\nname: tidy\ndescription: Cleans files.\n---\nLine 1\nLine 2\n";
    const expectedSkill = readSkillMd(lf);
    const expectedSplit = splitFrontmatter(lf);

    for (const variant of [
      `\uFEFF${lf}`,
      lf.replaceAll("\n", "\r\n"),
      `\uFEFF${lf.replaceAll("\n", "\r\n")}`,
      lf.replaceAll("\n", "\r"),
      `\uFEFF${lf.replaceAll("\n", "\r")}`,
    ]) {
      expect(readSkillMd(variant)).toEqual(expectedSkill);
      expect(splitFrontmatter(variant)).toEqual(expectedSplit);
    }

    // Only a single leading BOM is stripped, matching /^\\uFEFF/.
    expect(splitFrontmatter(`\uFEFF\uFEFF${lf}`)).toEqual({
      data: {},
      body: `\uFEFF${lf}`,
    });
    expect(splitFrontmatter("")).toEqual({ data: {}, body: "" });
  });

  it("repairs long unquoted colon values with whitespace in linear time", () => {
    const src = `---\nname: x\ndescription: a: b${" ".repeat(100_000)}z\n---\nbody\n`;
    const t0 = performance.now();
    const skill = readSkillMd(src);
    expect(performance.now() - t0).toBeLessThan(100);
    expect(skill.frontmatter).toBe("lenient");
    expect(skill.description?.startsWith("a: b")).toBe(true);
    expect(skill.description?.endsWith("z")).toBe(true);
  });
});
