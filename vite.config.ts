import { builtinModules } from "node:module";
import { defineConfig } from "vite-plus";

// schema and core run in the browser too, so they import no Node builtin and none of the Node-side packages.
const message = "schema and core are isomorphic: no Node builtins, kit, harnesses or loadsheet.";
const isomorphicImports = {
  paths: [...builtinModules, "@loadsheet/kit", "@loadsheet/harnesses", "loadsheet"].map((name) => ({
    name,
    message,
  })),
  patterns: [
    { group: ["node:*", "@loadsheet/kit/*", "@loadsheet/harnesses/*", "loadsheet/*"], message },
    // A relative path into a sibling package gets past the names above.
    { regex: "\\.\\./(.*/)?(kit|harnesses|loadsheet)(/|$)", message },
  ],
};

// harnesses and kit's main entry run in the browser too; kit's Node readers live in `@loadsheet/kit/node` and `@loadsheet/kit/files`.
const nodeMessage =
  "harnesses and kit's main entry are isomorphic: no Node builtins, @loadsheet/kit/node or @loadsheet/kit/files.";
const nodeFreeImports = {
  paths: [...builtinModules, "@loadsheet/kit/node", "@loadsheet/kit/files"].map((name) => ({
    name,
    message: nodeMessage,
  })),
  patterns: [
    { group: ["node:*"], message: nodeMessage },
    // A relative path into kit's node folder gets past the names above.
    { regex: "^\\.\\.?/(.*/)?node(/|$)", message: nodeMessage },
  ],
};

// The report UI renders in the browser and, inside apps/site, on Nuxt's server: no Node builtins, none of the
// Node-side packages, and nothing from Nuxt, so the shell that mounts it stays free to be Vite or Nuxt.
const uiMessage =
  "@loadsheet/ui runs in the browser and in Nuxt SSR: no Node builtins, kit, harnesses, loadsheet or Nuxt.";
const uiImports = {
  paths: [
    ...builtinModules,
    "@loadsheet/kit",
    "@loadsheet/harnesses",
    "loadsheet",
    "nuxt",
    "#imports",
    "#app",
  ].map((name) => ({ name, message: uiMessage })),
  patterns: [
    {
      group: [
        "node:*",
        "@loadsheet/kit/*",
        "@loadsheet/harnesses/*",
        "loadsheet/*",
        "nuxt/*",
        "#app/*",
      ],
      message: uiMessage,
    },
    { regex: "\\.\\./(.*/)?(kit|harnesses|loadsheet)(/|$)", message: uiMessage },
  ],
};

// What `nuxt build` and `wrangler dev` write in apps/site.
const nuxtOutput = [
  "apps/site/.nuxt/**",
  "apps/site/.output/**",
  "apps/site/.vitehub/**",
  "apps/site/.wrangler/**",
];

// resolve runs in a Cloudflare Worker too: no git, no child processes, and no CLI or fleethosts.
const workerMessage =
  "resolve runs in a Cloudflare Worker: no child processes, git, loadsheet or fleethosts.";
const workerImports = {
  paths: ["child_process", "node:child_process", "simple-git", "loadsheet", "fleethosts"].map(
    (name) => ({ name, message: workerMessage }),
  ),
  patterns: [{ group: ["loadsheet/*", "fleethosts/*"], message: workerMessage }],
};

// The loadsheet CLI runs on a fleet through fleethosts' root entry, and needs none of the others.
const loadsheetMessage = "loadsheet imports fleethosts' root entry, no other fleethosts entry.";
const loadsheetImports = {
  paths: [],
  patterns: [{ group: ["fleethosts/*"], message: loadsheetMessage }],
};

// A message's text goes to the local program that calls `readMessages`, and a session's steps,
// tool input and output among them, to the one that calls a reader of `@loadsheet/harnesses/sessions`;
// neither reaches anything loadsheet runs or serves: the CLI, the scan and its cache, and the web
// never import the readers or the walk. A path with no `importNames` refuses every form of import,
// a namespace import included.
const messagesMessage =
  "A message's text never reaches a command, a Scan, a Report, the cache or the web: no @loadsheet/harnesses/messages and no @loadsheet/kit/messages here.";
const sessionsMessage =
  "A session's steps and tool input and output never reach a command, a Scan, a Report, the cache or the web: no @loadsheet/harnesses/sessions here.";
const workflowsMessage = "Read candidate tool names only in the standalone workflow adapter.";
const privateImports = {
  paths: [
    { name: "@loadsheet/harnesses/messages", message: messagesMessage },
    { name: "@loadsheet/kit/messages", message: messagesMessage },
    { name: "@loadsheet/harnesses/sessions", message: sessionsMessage },
    { name: "@loadsheet/harnesses/workflows", message: workflowsMessage },
  ],
  patterns: [
    // A relative path to the readers, the walk or their types gets past the names above.
    {
      regex: "^\\.{1,2}/(.*/)?((claude-code|codex|pi|t3|written)-)?messages(\\.ts|\\.mjs)?$",
      message: messagesMessage,
    },
    { regex: "^\\.{1,2}/(.*/)?sessions(\\.ts|\\.mjs|/.*)?$", message: sessionsMessage },
    { regex: "^\\.{1,2}/(.*/)?workflows(\\.ts|\\.mjs|/.*)?$", message: workflowsMessage },
  ],
};
/** `base` with the guard of the private entries added to it. */
const withPrivateGuard = (base: {
  paths: { name: string; message: string }[];
  patterns: object[];
}) => ({
  paths: [...base.paths, ...privateImports.paths],
  patterns: [...base.patterns, ...privateImports.patterns],
});

export default defineConfig({
  run: {
    tasks: {
      "packages:build": {
        // The web UI builds first: `loadsheet` copies its page into dist/web.
        command: 'pnpm -r --filter "./packages/*" --filter @loadsheet/page run build',
        cache: {
          input: [
            "packages/*/src/**",
            "packages/ui/src/**",
            "packages/schema/schema/**",
            "packages/*/package.json",
            "packages/*/tsdown.config.ts",
            "apps/page/src/**",
            "apps/page/index.html",
            "apps/page/package.json",
            "apps/page/vite.config.ts",
            "packages/*/README.md",
            "packages/*/LICENSE",
            "tsdown.shared.ts",
            "tsconfig.json",
            "package.json",
            "pnpm-lock.yaml",
            "pnpm-workspace.yaml",
            ".node-version",
            "vite.config.ts",
          ],
          output: ["packages/*/dist/**", "apps/page/dist/**"],
          env: ["NODE_ENV"],
        },
      },
    },
  },
  test: {
    projects: [
      {
        test: {
          name: "packages",
          include: ["packages/*/test/**/*.test.ts"],
          exclude: ["**/node_modules/**", "packages/ui/**"],
          // The CLI under test is read by a plain reader, not by the agent that runs the tests: readerly reads AI_AGENT.
          env: { AI_AGENT: "0" },
        },
      },
      // The report UI, with Vue's plugin and its aliases to the workspace sources.
      "packages/ui",
      // The CLI page's own tests, with its aliases to the workspace sources.
      "apps/page",
      // loadsheet.dev's server code that runs without Nuxt; e2e.mjs checks a running site.
      { test: { name: "site", include: ["apps/site/test/**/*.test.ts"] } },
    ],
  },
  staged: {
    "*": "vp check --fix",
  },
  fmt: { ignorePatterns: ["**/dist/**", ...nuxtOutput] },
  lint: {
    ignorePatterns: ["**/dist/**", ...nuxtOutput],
    options: { typeAware: true, typeCheck: false },
    overrides: [
      {
        files: ["packages/core/src/**", "packages/schema/src/**"],
        rules: { "no-restricted-imports": ["error", isomorphicImports] },
      },
      {
        files: ["packages/harnesses/src/**", "packages/kit/src/**"],
        rules: { "no-restricted-imports": ["error", withPrivateGuard(nodeFreeImports)] },
      },
      {
        // Everything `@loadsheet/kit/node` exports, the scan, its cache and its workers among it.
        files: ["packages/kit/src/node/**"],
        rules: { "no-restricted-imports": ["error", privateImports] },
      },
      {
        // The walk itself, the one file of kit's node folder that reads a message's text.
        files: ["packages/kit/src/node/messages.ts"],
        rules: { "no-restricted-imports": "off" },
      },
      {
        // The readers the walk is given and the lookup a caller joins to it, which no other file
        // of harnesses imports.
        files: [
          "packages/harnesses/src/messages.ts",
          "packages/harnesses/src/claude-code-messages.ts",
          "packages/harnesses/src/codex-messages.ts",
          "packages/harnesses/src/pi-messages.ts",
          "packages/harnesses/src/host-messages.ts",
          "packages/harnesses/src/written-messages.ts",
        ],
        rules: { "no-restricted-imports": ["error", nodeFreeImports] },
      },
      {
        // Standalone readers, which no other file of harnesses imports.
        files: [
          "packages/harnesses/src/sessions.ts",
          "packages/harnesses/src/sessions/**",
          "packages/harnesses/src/workflows.ts",
          "packages/harnesses/src/workflows/**",
        ],
        rules: { "no-restricted-imports": ["error", nodeFreeImports] },
      },
      {
        files: ["packages/ui/src/**"],
        rules: { "no-restricted-imports": ["error", withPrivateGuard(uiImports)] },
      },
      {
        files: ["packages/resolve/src/**"],
        rules: { "no-restricted-imports": ["error", withPrivateGuard(workerImports)] },
      },
      {
        files: ["packages/loadsheet/src/**"],
        rules: { "no-restricted-imports": ["error", withPrivateGuard(loadsheetImports)] },
      },
      {
        files: ["apps/page/src/**", "apps/site/app/**", "apps/site/server/**"],
        rules: { "no-restricted-imports": ["error", privateImports] },
      },
      {
        // Cleaned of any and of casts the types already prove: keep them so.
        files: [
          "packages/schema/src/**",
          "packages/resolve/src/**",
          "packages/loadsheet/src/**",
          "packages/kit/src/**",
          "packages/core/src/**",
          "apps/page/src/**",
          "apps/page/vite.config.ts",
          "apps/site/app/**",
          "apps/site/server/**",
          "apps/site/scripts/**",
          "packages/harnesses/src/**",
          "packages/ui/src/index.ts",
          "packages/ui/src/lib/*.ts",
          "packages/ui/src/components/**",
          "packages/ui/src/views/**",
        ],
        rules: {
          "typescript/no-explicit-any": "error",
          "typescript/no-unnecessary-type-assertion": "error",
          "typescript/no-unnecessary-condition": "error",
        },
      },
    ],
  },
});
