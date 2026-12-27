// End-to-end check of a running loadsheet.dev: `node apps/site/test/e2e.mjs http://localhost:4384`.
import { strict as assert } from "node:assert";
import { parseReport } from "@loadsheet/schema";

const base = (process.argv[2] ?? "http://localhost:4384").replace(/\/+$/, "");
const PACK = "mattpocock/skills";
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed++;
    console.log(`FAIL ${name}\n     ${error.message.split("\n").join("\n     ")}`);
  }
}

// Pages are asked for as a browser does, so an error comes back as a page; /api as a script does, so it comes as JSON.
const get = (path) =>
  fetch(`${base}${path}`, {
    redirect: "manual",
    headers: { accept: path.startsWith("/api/") ? "application/json" : "text/html" },
  });
const escapeHtml = (s) =>
  s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
/** The HTML the server sent, up to its first script: what a reader sees before any JavaScript runs. */
// The markup alone, so a check can't pass on the Nuxt payload or another script's text.
const withoutScripts = (html) => html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "");

let pack;
await check("/api/resolve answers a pack Report that parseReport accepts", async () => {
  const res = await get(`/api/resolve?source=${encodeURIComponent(PACK)}`);
  const text = await res.text();
  assert.equal(res.status, 200, `status ${res.status}: ${text.slice(0, 300)}`);
  assert.match(
    res.headers.get("cache-control") ?? "",
    /^public, max-age=\d+, stale-while-revalidate=600$/,
    `unexpected cache-control: ${res.headers.get("cache-control")}`,
  );
  const body = JSON.parse(text);
  assert.equal(body.mode, "pack");
  pack = parseReport(body);
  assert.ok(pack.sheet[0].lines.length > 0, "the pack has no lines");
});

await check(`/pack/${PACK} markup holds each skill's name and description`, async () => {
  assert.ok(pack, "no pack from /api/resolve");
  const res = await get(`/pack/${PACK}`);
  assert.equal(res.status, 200);
  assert.equal(
    res.headers.get("cache-control"),
    "public, max-age=300, stale-while-revalidate=600",
    "missing edge cache-control on 200 pack SSR HTML",
  );
  const html = withoutScripts(await res.text());
  const skills = pack.sheet[0].lines.filter((l) => l.ref.kind === "skill" && l.description);
  assert.ok(skills.length > 0, "the pack lists no skill with a description");
  for (const l of skills) {
    assert.ok(html.includes(escapeHtml(l.ref.name)), `missing skill name ${l.ref.name}`);
    // The table shows each description's first sentence; the rest opens on click.
    const first = l.description.match(/^.*?[.!?](?=\s|$)/s)?.[0] ?? l.description;
    assert.ok(html.includes(escapeHtml(first)), `missing description of ${l.ref.name}: ${first}`);
  }
});

await check("/pack for a missing repository answers 404 without public cache-control", async () => {
  const res = await get("/pack/loadsheet-nonexistent-owner-404/no-such-repo");
  assert.equal(res.status, 404);
  const cc = res.headers.get("cache-control") ?? "";
  assert.ok(!cc.includes("public"), `404 pack response should not be publicly cached: ${cc}`);
});

for (const source of ["/etc", "file:///etc", "git@github.com:a/b", "ssh://git@github.com/a/b"]) {
  await check(`/api/resolve refuses ${source} with 400`, async () => {
    const res = await get(`/api/resolve?source=${encodeURIComponent(source)}`);
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.data?.code, "unsupported-source", JSON.stringify(body));
  });
}

await check("/mcp answers MCP clients as the docs MCP server", async () => {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "e2e", version: "0" },
      },
    }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(body.result?.serverInfo, JSON.stringify(body));
  const stream = await fetch(`${base}/mcp`, { headers: { accept: "text/event-stream" } });
  assert.ok(
    !(stream.headers.get("content-type") ?? "").includes("text/html"),
    "an event-stream GET got the page",
  );
  await stream.body?.cancel();
});

await check("/report HTML holds no Report data", async () => {
  const res = await get("/report");
  assert.equal(res.status, 200);
  const html = await res.text();
  for (const marker of ['"sheet"', '"findings"', '"harness"', "used before you type"])
    assert.ok(!html.includes(marker), `found ${marker}`);
});

await check("a made-up path answers 404", async () => {
  const res = await get("/no-such-page-here");
  assert.equal(res.status, 404);
  assert.match(await res.text(), /loadsheet has no page here/);
});

for (const name of ["v1.json", "scan.v1.json", "config.v1.json"]) {
  await check(`/schema/${name} serves the schema its $id names`, async () => {
    const res = await fetch(`${base}/schema/${name}`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).$id, `https://loadsheet.dev/schema/${name}`);
  });
}

for (const docsPath of ["/docs", "/docs/reference/rules"]) {
  await check(
    `${docsPath} answers 200 with lean docs CSS, comark-code, and CopyButton styles`,
    async () => {
      const res = await get(docsPath);
      assert.equal(res.status, 200);
      const html = await res.text();
      assert.ok(
        !html.includes("ui-sdk loadsheet"),
        `${docsPath} renders inside the loadsheet layout`,
      );
      assert.ok(html.includes('id="nuxt-ui-colors"'), `${docsPath} missing nuxt-ui-colors style`);
      assert.ok(
        html.includes('id="ui-sdk-layer-order"'),
        `${docsPath} missing ui-sdk-layer-order style`,
      );
      assert.ok(
        html.includes("data-comark-code"),
        `${docsPath} missing comark-code stylesheet mark`,
      );
      const links = [...html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*>/gi)].map((m) => m[0]);
      assert.ok(links.length > 0, `${docsPath} missing stylesheet links`);
      let combinedCss = "";
      for (const link of links) {
        assert.ok(!/\bdisabled\b/.test(link), `${docsPath} has disabled stylesheet link: ${link}`);
        assert.ok(
          !/\/_nuxt\/entry\.[^"]+\.css/.test(link),
          `${docsPath} links empty entry.css: ${link}`,
        );
        const href = link.match(/href="([^"]+)"/)?.[1];
        assert.ok(href, `stylesheet link missing href: ${link}`);
        const cssRes = await fetch(`${base}${href}`);
        assert.equal(cssRes.status, 200, `stylesheet ${href} returned ${cssRes.status}`);
        const css = await cssRes.text();
        assert.ok(!css.includes("KaTeX_"), `stylesheet ${href} references KaTeX fonts`);
        combinedCss += `${css}\n`;
      }
      assert.ok(combinedCss.includes("copy-button"), `${docsPath} CSS missing CopyButton styles`);
      assert.ok(combinedCss.includes(".ck-bar"), `${docsPath} CSS missing comark-code styles`);
      assert.ok(
        !combinedCss.includes("@layer ui-sdk"),
        `${docsPath} CSS still includes dead kit @layer ui-sdk`,
      );
    },
  );
}

for (const path of ["/", "/skills", "/skills/cursor/plugins/pstack"]) {
  await check(`${path} serves active stylesheets without nuxt-ui-colors or entry.css`, async () => {
    const res = await get(path);
    assert.equal(res.status, 200);
    const html = await res.text();
    assert.ok(!html.includes('id="nuxt-ui-colors"'), `${path} should not inline nuxt-ui-colors`);
    assert.ok(html.includes('id="ui-sdk-layer-order"'), `${path} missing ui-sdk-layer-order`);
    const links = [...html.matchAll(/<link\b[^>]*rel="stylesheet"[^>]*>/gi)].map((m) => m[0]);
    assert.ok(links.length > 0, `${path} missing stylesheet links`);
    for (const link of links) {
      assert.ok(!/\bdisabled\b/.test(link), `${path} has disabled stylesheet link: ${link}`);
      assert.ok(!/\/_nuxt\/entry\.[^"]+\.css/.test(link), `${path} links entry.css: ${link}`);
      const href = link.match(/href="([^"]+)"/)?.[1];
      assert.ok(href, `stylesheet link missing href: ${link}`);
      const cssRes = await fetch(`${base}${href}`);
      assert.equal(cssRes.status, 200, `stylesheet ${href} returned ${cssRes.status}`);
      assert.ok((await cssRes.text()).trim().length > 10, `stylesheet ${href} is empty`);
    }
    if (path === "/skills/cursor/plugins/pstack") {
      assert.ok(withoutScripts(html).includes("SKILL.md"), "pstack SSR markup missing SKILL.md");
      const nuxtData =
        html.match(/<script\b[^>]*id="__NUXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i)?.[1] ?? "";
      assert.ok(
        nuxtData.length < 4096,
        `pstack __NUXT_DATA__ duplicated file list (${nuxtData.length} bytes)`,
      );
    }
  });
}

if (failed) {
  console.log(`\n${failed} check(s) failed`);
  process.exit(1);
}
console.log("\nall checks passed");
