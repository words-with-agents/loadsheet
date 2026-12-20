---
title: Check a pack before installing
description: Compare a skill pack for another harness, weigh a local directory or public GitHub repository and check pack limits.
navigation.order: 5
---

A local folder pack weighs files on disk without scanning sessions or contacting GitHub. Packs default to `claude-code` and accept one `--harness` override. Passing multiple `--harness` flags fails because a pack is weighed for one harness.

## Compare a local folder for Codex

Reuse `./my-skills` from [Weigh one skill](/docs/guide) to weigh it for Codex. Running `npx` may contact npm. Without `--no-cache`, this also saves a cached HTML snapshot and opens it in a local non-SSH terminal unless `--no-open` is set ([Privacy](/docs/guide/privacy)).

```sh
npx loadsheet ./my-skills --harness codex
```

```text
loadsheet@0.4.2: pack my-skills
Weighed for codex from its files alone: a pack has no sessions, so no usage.

codex: 1 line, ~14 tokens listed
  tokens  listed  body  item
      14      57    31  skill:footer
```

Pack text uses the full renderer and still limits the table to the heaviest lines. Packs have no sessions or usage, so only non-usage rules such as `expensive-description` run. Pack fixes target files relative to the pack folder. Machine-and-fleet flags (`--fleet`, `--scan`, `--timeout` and `--github`) fail with an error naming the flag.

Prefix any folder named after a command or harness with `./`, such as `./build` or `./usage`. The word `fleet` is not dispatched as a command, though `./fleet` works too. Clone private or non-GitHub sources locally and run `npx loadsheet ./my-skills`.

## Weigh a public GitHub repository

GitHub URLs fetch a public repository archive without git. Missing or private repositories and unknown refs fail with a not-found or private error.

```sh
npx loadsheet https://github.com/mattpocock/skills
npx loadsheet https://github.com/mattpocock/skills --harness codex
npx loadsheet https://github.com/anthropics/skills/tree/main/skills
```

Use `https://github.com/<owner>/<repo>`, optionally followed by `/tree/<ref>` or `/tree/<ref>/<folder>`.

## Check a pack on loadsheet.dev

Paste a GitHub URL or `owner/repo` on [loadsheet.dev](https://loadsheet.dev). The site uses skills CLI discovery code to show descriptions and token estimates. Its resolver takes no token, reads public GitHub repositories only and does not persist repositories, though it permits `300` seconds of public caching.

## Next

- [Weigh one skill](/docs/guide), create `./my-skills`
- [Rules](/docs/reference/rules), pack rules
- [Privacy](/docs/guide/privacy), GitHub traffic
