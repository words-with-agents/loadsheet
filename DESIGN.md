# loadsheet web design

The web UI shows what an agent loads before you type, against its context window. Every block is sized by its tokens and coloured by its kind. Everything else (type, chrome, copy) stays quiet so the map carries the page.

Its views, components and styles live in `@loadsheet/ui` (`packages/ui`); the paths below are under `packages/ui/src`. Two apps mount them. `apps/site` is loadsheet.dev, a Nuxt app on ViteHub that registers the views under its own path routes. `apps/page` is the single HTML file the CLI writes: `src/main.ts` reads an inlined report, installs `createLoadsheet()` (`lib/state.ts`, where the report on screen lives, given to views through provide/inject) and mounts the hash router in `src/routes.ts`. Views link by route name (`home`, `report`, `fixes`, `usage`, `my-skills`, `pack`, and on the site `skills`, `skill-pack`, `skill-compare`), so a Nuxt app can mount them under its own routes.

## Tokens

The CSS loads in this order (`styles/index.css`, exported as `@loadsheet/ui/styles.css`): the layer order `theme, base, ui-sdk, components, utilities`, the kit's `tokens.css` and `default.scoped.css`, then `styles/tokens.css`, then `styles/app.css`. Everything is scoped to the element with `class="ui-sdk loadsheet"` (`<body>` in `apps/page`), so the page can sit inside a site with its own theme, Nuxt UI or Tailwind: the kit styles only inside `.ui-sdk`, and `app.css` prefixes every rule with `:where(.loadsheet)`, which keeps each rule's specificity.

- `tokens.css` sets the kit's shadcn names (`--background`, `--foreground`, `--card`, `--muted`, `--muted-foreground`, `--border`, `--input`, `--primary`, `--ring`) and loadsheet's own names (below). Each colour is defined twice: on `.loadsheet`, and again under `[data-theme="dark"]`, which the host sets on `<html>`.
- `app.css` uses only `var(--…)` names. If a colour isn't a token, add it to both theme blocks in `tokens.css` first. A hex value in `app.css` or a `.vue` file breaks dark mode.

| Role                                               | Token                                            |
| -------------------------------------------------- | ------------------------------------------------ |
| Page / panel / sunk well                           | `--background` / `--card` / `--muted`            |
| Text / secondary text                              | `--foreground` / `--muted-foreground`            |
| Hairline / control border                          | `--border` / `--input`                           |
| Ink (the one solid button)                         | `--primary` on `--primary-foreground`            |
| Accent: `$` prompt, savings, row links, focus ring | `--acc` (selection tint: `--acc-tint`)           |
| Block corner / card corner                         | `--r-b` (3px) / `--r-lg` (8px)                   |
| Motion curve                                       | `--ease`                                         |
| Report header height                               | `--bar`                                          |
| Status: fine / rewrite / problem / out             | `--s-ok` / `--s-info` / `--s-warn` / `--s-error` |

The kit's rules sit in `@layer ui-sdk`, and every rule in `app.css` is unlayered, so `app.css` always wins. Wrap a reset of a bare element in `:where()` and skip kit parts, e.g. `button:where(:not([data-slot]))`. A plain `button { background: none }` blanks the solid button. At specificity 0,1,1 it also beat `.b` and wiped the colour off every treemap block.

## Type

Three faces, all inlined into the single built HTML file:

- `--font-pixel` (Geist Pixel Square), always weight 400, through `.px` or the `.lock` wordmark. Use it for exactly three things: the wordmark, the page `h1`, and the state title (`[data-slot="vh-empty-title"]`). Body text, labels and numbers in pixel type become unreadable below 20px.
- `--font-sans` (Geist): all running text. Body is 14px; secondary lines are 13–13.5px. Nothing goes below 10.5px (the strip label in a block).
- `--font-mono` (Geist Mono), through `.mono` or `code`: item names, paths, commands, and every number. Numbers use `.num` (mono with tabular figures), so columns line up.

Page titles: `.ph h1` is 34px (28px under 760px); the landing `h1` is 46px.

## Kinds and the hatch

Each loaded thing has one kind colour: `--k-mcp`, `--k-instr`, `--k-skill`, `--k-agent`, plus `--k-pskill` for skills that live in the project and `--k-harness` for the harness's own prompt on the report page. `--logo-claude` is only for Claude Code's mark in the harness switch. Add the class `k-mcp`, `k-instr`, `k-skill`, `k-agent`, `k-dead` or `k-h` to an element and it sets `--c`. An `i` with one of those classes renders a 10–11px square; `.b` renders a block. Kind names come from `KINDS` / `kindName()` in `lib/report.ts`.

- Never used (`isDead()`): use `k-dead`, never the item's kind. It draws the red hatch (`--hatch-dead`) with a 1.5px `--k-dead` inset ring. Dead always outranks kind, so the reader sees waste before category.
- The harness's own prompt: use `k-h`, which draws the grey hatch (`--hatch-h`). It is context the user can't remove, so it is neither a kind nor dead.
- Text on a solid kind block is `--on-k`. On a hatch, the label sits on a `--background` pill.

## The report page (`views/Report.vue`)

It answers one question: how much of the window a session started now uses before you type. `lib/context.ts` turns the sheet into a `Context` (`contextOf`): one segment per kind with every installed line at its full tokens, plus a harness segment for `fixedTokens` minus what your files add. Lines without `scope` are no longer installed and stay out. History (means, never-used) isn't on this page.

- The headline is the total in pixel type, then "tokens used before you type, out of a {window} chat limit" and a "?" (`.dhelp`) that says what a token is. When built-ins aren't measured, the headline labels the count as tokens from your setup. The window is the Report's, or `DEFAULT_WINDOW` (200k) for a Report that predates it.
- Under it, one sentence from `takeaway()` describes the setup for someone who has never counted tokens: light, the heaviest part, or the share of the limit once half is gone. It never tells the reader what to change; fixes live on the Fixes page.
- `components/ContextBar.vue`: the whole window as one bar, scaled to fit the startup segments if they're over the limit. Beneath it a key names each colour with its tokens ("{harness}, built-in", then each segment), and "Free for your chat" sits at the right. Both the key and table show zero if setup already fills the window, or unknown if built-ins aren't measured and setup leaves room. Clicking a segment, or its name in the key, selects it in both views.
- Under the bar, left of the view switch, a plain `.fixl` link reads "N fixes" and opens `/report/fixes`. It is hidden when the harness has no fixes. The rules' findings live on that page, not on this one. The Fixes page leads back with a plain "← Report" link (`.back`) above its title, keeping `h` and `r`.
- A SegmentedControl switches Map and Table, kept in `?view=table`. The map is the default.
- `components/ContextMap.vue`: segments squarified (7% floor), ordered by `RANK`, skills biggest top-left. The harness is a fixed strip under the map with a link to its docs (`HDOC`), never a block. Segment tooltips carry each kind's `about`, one plain sentence on what it is. Personal skills get one tile each; a plugin or other source is one tile with an "Open table" button; other kinds fold small items into "+N more". Tile text is 10px mono and hides when the tile is too small. Clicking a skill tile opens the table on that row.
- `components/ContextTable.vue`: one row per segment, then source groups for skills, then items, heaviest first. Lists over six show the top five plus a full-width "Show more" row. Skills with 0 tokens sit in "Installed, not loaded". A description shows its first sentence and expands on click; the "?" button's tooltip says where it comes from. The last row is the free window. The pack page renders the same table over the pack's lines with `:free="false"`, every skill listed and described, so its rows match the report's table.
- The map and the table share one `ViewState` through `provide(VIEW)`, so selection, open rows and search survive a switch.

## The report's pages and usage

The report header (`views/ReportShell.vue`) holds the logo and the pages (`nav.pages`) left, the harness switch centred, and "See your Wrapped", Share and the theme right. Share opens `components/ShareDialog.vue`, the kit Dialog: it says what the link holds and leaves out (what `shareableReport` keeps), and gives the link with a solid "Copy link". The pages are Setup (the report and its fixes), Usage, Activity and Skills. Usage, Activity and Skills appear when the report holds their data, and the nav shows when there is more than one page. The harness switch shows only on Setup, its fixes and Skills. Under 760px the pages and the harness switch take a second row and Wrapped reads "Wrapped"; under 420px the switch shows only the marks.

Usage (`views/Usage.vue`) asks one question per tab, with the `@ui-sdk/vue` Tabs kept in `?tab=`: Projects, Threads, and more as their data lands. A tab shows only when it has rows. Each tab is a pixel headline that changes with it, at most one chart, and one table.

## Tables and charts

Every table on the report pages is built from the same cells, in `components/` with their maths in `lib/table.ts`. Wrapped keeps its own look and none of this applies to it.

| Column holds                               | Cell                                                                                                                                                      |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A count or tokens                          | `TableBar`: the number and a 6px `--acc` track scaled to the column's largest row (the All row aside). No separate Share column.                          |
| A composition (merged / closed / open)     | `TableSplit`: one track split into its parts, the first in `--acc`.                                                                                       |
| A rate (a percent, or an average per item) | `TableHeat`: the rate tinted by its distance from the All row's, `--acc` where better and `--s-warn` where worse, with the difference written ("+23 pt"). |
| Tokens per day                             | `TableSpark`: a 30-day line in `--acc`, only when the report holds more than one day.                                                                     |

- Never a bar and a tint in one cell. Say which way is better for each rate (`better="higher"` or `"lower"`); the full tint is the largest distance in the column (`spreadOf`).
- Usage's Projects table is the exception: Sessions and Tokens are plain numbers beside the sparkline, since a bar there read as progress.
- The All row is last, under a 1px `--foreground` rule, with plain numbers.
- Headers of number columns sort (`SortHeader`, `useSort`): heaviest first, pressed again to flip.
- A rate gets a tint only when every row's numerator is observed for all of its denominator; otherwise it is a plain number. Compacted on Usage is plain: sessions read only from Codex's state database carry no compactions, observed or not, so a low rate there would read as "better" when it is only unseen.
- A rate from fewer than `LOW_SAMPLE` (30) samples shows untinted, its number in `--muted-foreground`. The row's counts, bars and sparkline stay at full strength: a count is exact however small, only a rate from few samples is unreliable.
- A list shows its top five, then one full-width "Show N more" row.
- A grid or matrix is a chart, read across its rows, so it shows up to 12 rows before its "Show N more"; lists and tables stay at five.
- Opened, the "Show N more" row stays below the list and reads "Show less", so the button you pressed keeps focus.
- A page whose one job is to search a single list, like the Skills page, shows 40 rows before "Show more".
- Under 760px the tracks, the sparklines and the written difference hide; the numbers and the tint stay.
- A chart sits above a table only when it shows what the columns can't, such as how two rates of the same rows relate. Colours are `--acc`, `--s-warn` and `--k-dead` for never used; kind and harness colours go only on kinds and harnesses. No colour per org or project, no share strip.

## The Activity page (`views/Activity.vue`)

It answers one question: which agents are working, and what did they do over the last 3 days. `lib/activity.ts` turns `usage.activity` into chats (`activityOf`): one per thread, its main conversation's runs joined across models and projects, each subagent its own lane. "Now" is the report's `generatedAt`; a lane is running when its last request is under 5 minutes before it.

- It is the "Activity" entry in the header's pages, after Usage, shown when the usage holds activity. The header hides the harness switch here, as on Usage.
- The Usage frame: "← Report", the pixel h1 "N agents running now" with the number in `--acc`, and one subline counting chats and subagents.
- Tools: a SegmentedControl by harness with each one's mark and count, a SegmentedControl for 6h, 24h and 3 days, and −, + and Now buttons.
- One card. Its sticky top holds "Working at once" with the peak and the axis canvas, whose strip shows chats in `--acc` and chats plus subagents in `--acc-tint`, per minute. Under it a 300px list beside the timeline canvas, rows grouped by project, running projects first. A chat row is its harness mark, its title (untitled ones muted, by project) and how long ago it stopped; its bursts are its harness colour (`--logo-claude`, `--logo-codex`, else `--k-harness`) joined by an idle line, with up to 3 subagent lanes in `--k-agent` under them. Clicking a chat opens its subagents, one row each, named by type.
- Drag or wheel pans, ctrl+wheel or the axis zooms, the arrow keys and +/− work too. Canvas colours are read from the tokens through a hidden probe and redrawn when the theme changes.
- Under 720px the list is 140px and drops the counts, ages, models, subagent ages and the zoom buttons.

## The skill pack reviews (`views/Skills.vue`, `SkillPack.vue`, `SkillCompare.vue`)

loadsheet.dev reviews a few public skill packs at `/skills`: a sortable table, one page per pack, and a comparison per job. `apps/site/scripts/skill-packs.ts` measures each pack at a pinned commit into `apps/site/app/skills/packs.json` and one file list per pack; the review text is `copy.json`. Only file lists are committed: the pack page's file tree (the kit's `Tree`, `components/SkillFiles.vue`, given `packSource()` from `lib/skills.ts`) fetches a file's text from raw.githubusercontent.com at that commit when it opens.

- Every bar and share is drawn against the setup budget, `setupBudget()` in `@loadsheet/core`: 5% of the window, 10,000 tokens of 200k, with 10% as too heavy. Never draw against the largest pack.
- Those bars estimate the full Claude Code skill listing, not the installed pack's runtime cost. The `SKILL.md` body metric excludes front matter and supporting files.
- `components/SkillBlocks.vue` puts one block per listed skill on a track that is the whole budget, so the empty part is what's left.
- Their styles are in `styles/skills.css`, every class `sk-`.

## The Skills page (`views/MySkills.vue`)

`/report/skills` lists every installed skill of the current harness so the user can read each one. It is the skill pack table on loadsheet.dev, over the user's own skills: the same markup and `skills.css` classes, and the same file browser. It follows Usage and Activity in the header (`ReportShell.vue`), appears when the report lists an installed skill, and shows the harness switch.

- One `.sk-t` table: Skill | Source | Uses | Last used | Tokens every session | Tokens when it runs. Uses and both token columns are `TableBar` cells, scaled to the rows the filters leave. Source, Last used and Tokens when it runs hide at 860px and under; under 760px the tracks hide, as in every table, and a name wraps anywhere rather than truncating. No KPI strip: the headline says how many skills there are and, when the harness reports calls, how many went unused in the report's window.
- "Never used" needs the harness's coverage to grade both `modelUse` and `userUse` above none; without it, Uses shows "–", the headline counts no unused skills and the use filter is hidden. A skill used in no session it loaded in shows `.chip.no` "never".
- A skill with 0 tokens every session gets `.chip` "not loaded", the Report's word for it. Only a pack's manifest says a skill is slash-only; on disk a 0 can also be a skill the harness turned off, so the page doesn't say "slash-only".
- Search ranks a name over a description over SKILL.md text. A hit in a description is set in `--foreground` at weight 500, with no fill and no accent colour.
- Source and use filters are `fchip`s in `.sk-tools`. The number columns sort through `SortHeader` and `useSort`, heaviest first; nothing else sorts. Uses and Last used show when some skill has recorded calls, even when the harness reports only some kinds of call; "never" needs every kind. With no use to show, both columns leave the table with their headers, and it sorts by Tokens every session. Rows past the first 40 sit behind a full-width "Show more" row.
- A row opens in place to `components/SkillFiles.vue`, the pack page's file browser, given `folderSource()` from `lib/folders.ts`: the kit's `Tree` of the folder beside the picked file as raw text, front matter in `.sk-fm`. In the row it has no border of its own and is at most 640px tall.
- The files come only from `loadsheet --ui` (`skill-files.json`); a built or shared page lists the skills and says to run it. A folder that fails to load says so until its row is opened again.
- Its few rules of its own are in `styles/skills.css`, every class `sk-`.

## The treemap (`components/Treemap.vue`)

The landing page and the pack page draw sizes with this component.

- Pass `Block[]` built from the report: `value` comes from `costOn(sheet)`, never a literal. Groups go harness, mcp, instr, skill, agent. Each group is squarified, and inside it used blocks come first, then dead ones. A group narrower than 200px and taller than 1.5× its width stacks its blocks as full-width strips.
- A block shows its label only when it fits: name and number at ≥56×50px, a one-line strip at ≥64×16px, nothing smaller. The full name is always in the DOM as `.sr` text, so search, screen readers and the page test find it.
- Pass `:interactive="false"` when there is nothing to open (the pack page).
- The legend is `components/Legend.vue`, fed by `totals(sheet)`.

## Buttons

Use the kit button (`data-slot="button"`) for any action. Navigation styled as a button is a `RouterLink` with `data-slot="button"`.

Variants (set with `data-variant`): none (outlined, the default), `solid`, `ghost`. Sizes (set with `data-size`): `sm` (28px), none (36px), `lg` (40px). Those are all the overrides `app.css` restyles. Any other kit variant renders off-brand.

```
Is it the main action of this view?
 ├── Yes → data-variant="solid" (data-size="lg" in a page head). One per view.
 └── No
      ├── Icon only (close, theme) → data-variant="ghost" with aria-label
      ├── Copy a command → <CopyButton> (sm, hairline square, turns --acc when done)
      └── Default → no variant (outlined)
```

```vue
<!-- Correct: the page's one ink button -->
<button
  type="button"
  data-slot="button"
  data-variant="solid"
  data-size="lg"
>Copy prompt for your agent</button>
<!-- Incorrect: a second solid in the same view; the head loses its one action -->
<RouterLink data-slot="button" data-variant="solid" to="/">Go home</RouterLink>
```

On every pressable thing, `:active` scales to .96. Hover styles live only inside `@media (hover: hover) and (pointer: fine)`, because a tap would otherwise leave them stuck. Focus is the global 2px `--acc` outline. Under `prefers-reduced-motion`, transitions drop to 0.

## Controls and chips

- Switching between peer views in place: the `@ui-sdk/vue` SegmentedControl. The harness switch sits centred in the report header, each item with its mark (`components/HarnessMark.vue`) and name. It lists the current harness and those with sessions in the report's window, setup lines or fixes. It is hidden when that leaves one. Claude Code and Codex have their own colour marks; Copilot CLI, Cursor, Gemini CLI, Grok and OpenCode have mono marks from @lobehub/icons in the text colour, and any other harness a plain square. The Map / Table switch sits above the view, right-aligned.
- Switching between peer content panels: `@ui-sdk/vue` Tabs (the landing start card).
- Filtering a list: `.fchip` buttons with `aria-pressed`. Status labels: `.chip`; "never used" is `.chip.no`.
- Commands: `components/Cmd.vue`, given `fixView(f)`. `cmd` shows a `$` prompt in `--acc`, `set` shows a front-matter key, and `ask` is a plain sentence for the agent in an outlined well.
- The Fixes head's one button, "Copy prompt for your agent", copies a single prompt for findings with edits in the selected agent's report. It asks a few grouped questions, each with one recommendation that lists every action and its target, then applies only accepted actions. There is no separate prompt per finding.
- Feedback after copying: the `copy()` toast in `lib/ui.ts`.

## States

- States go through `components/StateBox.vue` (the kit's `vh-empty`): the dashed four-block glyph, a pixel title, one sentence, then actions with at most one `solid`. Use it for every dead end: no sessions for a harness (`NoSessions.vue`), nothing read, nothing to fix, a broken link, an unknown pack.

## Copy

- Each page gets a title plus at most one short line (`.sub`). No eyebrow line above the title, and no caption under a chart. No native `title` attributes: tooltips go through `showTip()` in `lib/ui.ts`.
- Keep control labels, the numbers, and the one-line reason on each fix (`evidence()`). Cut every other sentence that doesn't change what the reader does next.
- Numbers come from the report through `fmt()`. Anything the schema doesn't carry is left out, never written in.
- Title states as the fact ("Nothing to fix", "Cursor has no sessions here") and describe the next action in the button.

## Marks

The mark is four blocks: the ink harness, then MCP, instructions and skills. It lives in `components/Logo.vue` (`size`, `word`). The favicon in `index.html` is the same paths as an inline SVG with a dark-scheme media query. The touch icon is an inline 180px PNG of the mark on an ink tile.
