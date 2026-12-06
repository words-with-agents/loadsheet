#!/usr/bin/env node
// `loadsheet fleet ...` moved to fleetrc and only says so; `loadsheet usage query ...` answers a question from the scan cache, `loadsheet usage audit`
// every one and `loadsheet usage thread ...` one thread's cost; anything else is loadsheet's.
import { availableParallelism } from "node:os";
import { exit, validateReader } from "./common.ts";

// A scan makes thousands of metadata calls; libuv's default 4 threads serve them one cold inode at a time.
process.env.UV_THREADPOOL_SIZE ??= String(Math.min(16, availableParallelism()));

const argv = process.argv.slice(2);
const [first, ...rest] = argv;
// After `--` a word is a pack, whatever it looks like.
const options = argv.includes("--") ? argv.slice(0, argv.indexOf("--")) : argv;

validateReader();

if (first === "fleet")
  exit(
    "loadsheet fleet moved to fleetrc.",
    2,
    "Replace `loadsheet fleet` with `npx fleetrc` and keep your original arguments as typed.",
  );
else if (first === "usage" && rest[0] === "query")
  await import("./query.ts").then(({ run }) => run(rest.slice(1)));
else if (first === "usage" && rest[0] === "thread")
  await import("./query.ts").then(({ runThread }) => runThread(rest.slice(1)));
else if (first === "usage" && rest[0] === "audit")
  await import("./query.ts").then(({ run }) => run(rest.slice(1), { audit: true }));
else if (first === "build" || first === "wrapped" || options.includes("--ui"))
  await import("./ui.ts").then(({ run }) => run(argv));
else await import("./main.ts");
