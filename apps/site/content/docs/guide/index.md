---
title: Weigh one skill
description: Create a single-skill folder and measure its context listing cost with npx loadsheet before scanning your machine.
navigation.title: Weigh one skill
---

A pack is a skills folder or repository weighed from its files before installation.

> Agent prompt: `Read https://loadsheet.dev/docs/guide and explain how loadsheet weighs a pack without running commands or editing files.`

## Before you start

You need Node.js `>=22.20.0` with `npx`, a POSIX shell in a new empty writable directory, default configuration and package access. Needs no login, global install, prior chat, `jq` or home edit. Running `npx` may contact npm, while a folder pack reads only its files and scans no transcripts.

## 1. Create the folder

```sh
mkdir -p ./my-skills/footer
```

## 2. Write the skill

Write this file with a trailing newline.

```sh
cat > ./my-skills/footer/SKILL.md <<'END'
---
name: footer
description: Check footer links.
---
Check the links in the footer.
END
```

## 3. Weigh the pack

Run from the same directory.

```sh
npx loadsheet ./my-skills --no-cache
```

On `loadsheet@0.4.2`, the first six lines through `skill:footer` match this output.

```text
loadsheet@0.4.2: pack my-skills
Weighed for claude-code from its files alone: a pack has no sessions, so no usage.

claude-code: 1 line, ~8 tokens listed
  tokens  listed  body  item
       8      30    31  skill:footer
```

Running `npx loadsheet` needs no global install. The version comes from the invoked package, the row comes from `./my-skills/footer/SKILL.md`, and the harness defaults to `claude-code`. A listing is the entry a harness sends to the model for an installed skill. Column `listed` counts characters in that entry, and `tokens` estimates its token cost. Column `body` counts characters in the normalized skill body after removing matched frontmatter, loaded on invocation. Passing `--no-cache` writes no loadsheet cache or HTML snapshot and opens no browser, though `npx` may still cache the downloaded package.

## Next

- [Read your first Report](/docs/guide/reading), scan transcripts on this machine
- [Check a pack before installing](/docs/guide/packs), weigh this folder for Codex or from GitHub
- [Privacy](/docs/guide/privacy), review what stays local and what leaves
