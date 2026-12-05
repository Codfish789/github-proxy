// Real browser + native workerd, with all network served by local fixtures.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Miniflare } from "miniflare";
import { chromium, firefox } from "playwright";

const hash = (text) => "sha256-" + createHash("sha256").update(text).digest("base64");
const map = JSON.stringify({ imports: { react: "https://github.githubassets.com/assets/react.js" } });
const inline = 'window.inlineRan = "https://github.com/source";';
const css = '#result { color: rgb(15, 101, 188) }\n/*# sourceMappingURL=global.css.map */';
const main = `import React from 'react';
  const chunk = await import('./lazy.js');
  const data = await (await fetch('/owner/repo/data')).json();
  for (const name of ['octolytics-url', 'browser-stats-url']) {
    const response = await fetch(document.querySelector('meta[name="' + name + '"]').content, {method:'POST', body:'fixture metrics'});
    if (response.status !== 204) throw new Error('Telemetry must finish locally');
  }
  const props = JSON.parse(document.querySelector('[data-target="react-partial.embeddedData"]').textContent).props;
  const nav = await (await fetch(props.payloadsUrl)).json();
  if (nav.mode !== 'public-only' || nav.create_menu.showDocs !== false) throw new Error('Invalid guest navigation');
  const markup = JSON.parse(document.querySelector('#readme-data').textContent).payload.blob.richText;
  document.querySelector('#readme').innerHTML = markup;
  const updated = await (await fetch('/owner/repo/overview-files/main')).json();
  document.querySelector('#readme').innerHTML = updated[0].richText;
  document.querySelector('#result').textContent = React.name + ':' + chunk.value + ':' + data.value;
`;
const csp = `default-src 'none'; script-src https://github.githubassets.com '${hash(map)}' '${hash(inline)}'; style-src https://github.githubassets.com; connect-src 'self' https://github.githubassets.com`;
const fixtureHtml = `<html><head><meta name="octolytics-url" content="https://collector.github.com/github/collect">
  <meta name="browser-stats-url" content="https://api.github.com/_private/browser/stats">
  <link rel="stylesheet" href="https://github.githubassets.com/assets/global.css" integrity="${hash(css)}" crossorigin="anonymous">
  <script type="importmap">${map}</script><script>${inline}</script>
  <script type="module" src="https://github.githubassets.com/assets/main.js" integrity="${hash(main)}" crossorigin="anonymous"></script>
  </head><body><react-partial partial-name="global-nav-bar"><script type="application/json" data-target="react-partial.embeddedData">${JSON.stringify({ props: {
    owner: null, notifications: { fetchIndicatorEnabled: false }, copilot: { show: false }, commandPalette: null,
    payloadsUrl: "/_global-navigation/payloads.json?v=8",
  } })}</script></react-partial>
  <script type="application/json" id="readme-data">${JSON.stringify({ payload: { blob: { richText: '<img alt="fixture" src="https://camo.githubusercontent.com/images/readme.svg"><code>github.com</code>' } } })}</script>
  <main id="result">loading</main><div id="readme"></div></body></html>`;
const fixtures = {
  "/owner/repo": { body: fixtureHtml, headers: { "Content-Type": "text/html", "Content-Security-Policy": csp,
    "Cache-Control": "private, max-age=0, must-revalidate", "Referrer-Policy": "no-referrer-when-downgrade",
    "Set-Cookie": "logged_in=no; Domain=.github.com; Path=/; Secure" } },
  "/assets/main.js": { body: main, headers: { "Content-Type": "application/javascript", "Access-Control-Allow-Origin": "*" } },
  "/assets/react.js": { body: 'export default {name:"react-loaded"};', headers: { "Content-Type": "application/javascript", "Access-Control-Allow-Origin": "*" } },
  "/assets/lazy.js": { body: 'export const value="lazy-loaded";', headers: { "Content-Type": "application/javascript", "Access-Control-Allow-Origin": "*" } },
  "/assets/global.css": { body: css, headers: { "Content-Type": "text/css", "Access-Control-Allow-Origin": "*" } },
  "/assets/global.css.map": { body: JSON.stringify({ version: 3, file: "global.css", names: [], mappings: "AAAA",
    sources: ["app/assets/stylesheets/bundles/global/index.scss"] }), headers: { "Content-Type": "application/json" } },
  "/owner/repo/data": { body: '{"value":"data-loaded"}', headers: { "Content-Type": "application/json" } },
  "/images/readme.svg": { body: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="green"/></svg>', headers: { "Content-Type": "image/svg+xml" } },
  "/owner/repo/overview-files/main": { body: JSON.stringify([{ richText: '<img alt="updated" src="https://camo.githubusercontent.com/images/readme.svg"><code>github.com</code>' }]), headers: { "Content-Type": "application/json" } },
};
fixtures["/owner/repo/blocked"] = { ...fixtures["/owner/repo"], body: fixtureHtml.replace("</head>",
  '<script type="importmap">{"imports":{"evil":"https://github.githubassets.com/assets/evil.js"}}</script><script>window.untrusted=true</script></head>') };
let source = await readFile(new URL("../github.com/worker.js", import.meta.url), "utf8");
source = source.replace("const UPSTREAM_METRICS_SAMPLE_RATE = 0.01;", "const UPSTREAM_METRICS_SAMPLE_RATE = 0;");
const mock = `const fixtures=${JSON.stringify(fixtures)}; globalThis.fetch=async(request)=>{
  const fixture=fixtures[new URL(request.url).pathname];
  return fixture ? new Response(fixture.body,{headers:fixture.headers}) : new Response('missing fixture',{status:404});
};\n`;
const { compatibilityDate } = JSON.parse(await readFile(new URL("../workers.manifest.json", import.meta.url), "utf8"));
const runtime = new Miniflare({ modules: true, script: mock + source, compatibilityDate, cf: false });
const engine = process.argv.includes("--firefox") ? firefox : chromium;
const index = process.argv.indexOf("--executable");
let browser;
try {
  browser = await engine.launch({ headless: true, ...(index >= 0 ? { executablePath: process.argv[index + 1] } : {}) });
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [], failures = [], requests = [];
  const styleMaps = [];
  if (engine === chromium) {
    const debuggerSession = await context.newCDPSession(page);
    debuggerSession.on("CSS.styleSheetAdded", ({ header }) => {
      if (header.sourceURL.endsWith("/assets/global.css")) styleMaps.push(header.sourceMapURL);
    });
    await debuggerSession.send("DOM.enable");
    await debuggerSession.send("CSS.enable");
  }
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  page.on("requestfailed", (request) => failures.push(new URL(request.url()).pathname));
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (!["6github.com", "github-ghassets.6github.com"].includes(url.hostname)) {
      failures.push("Unexpected external image request"); return await route.abort("blockedbyclient");
    }
    requests.push(url.pathname);
    const response = await runtime.dispatchFetch(request.url(), { method: request.method(), headers: await request.allHeaders() });
    const headers = Object.fromEntries(response.headers);
    delete headers["content-encoding"]; delete headers["content-length"];
    await route.fulfill({ status: response.status, headers, body: Buffer.from(await response.arrayBuffer()) });
  });
  const response = await page.goto("https://6github.com/owner/repo");
  assert.match(response.headers()["cache-control"], /private.*no-transform/);
  assert.equal(response.headers()["referrer-policy"], "strict-origin-when-cross-origin");
  await page.waitForFunction(() => document.querySelector("#result").textContent === "react-loaded:lazy-loaded:data-loaded");
  await page.waitForFunction(() => getComputedStyle(document.querySelector("#result")).color === "rgb(15, 101, 188)");
  const mapResponse = page.waitForResponse((response) => new URL(response.url()).pathname === "/assets/global.css.map");
  const debugMap = await page.evaluate(async () => {
    const cssUrl = document.querySelector('link[rel="stylesheet"]').href;
    const text = await (await fetch(cssUrl)).text();
    const ref = text.match(/sourceMappingURL=([^\s*]+)/)[1];
    const response = await fetch(new URL(ref, cssUrl));
    return { map: await response.json(), css: text };
  });
  assert.equal(debugMap.css, css);
  assert.deepEqual(debugMap.map.sources, []);
  assert.equal(debugMap.map.mappings, "");
  assert.match((await mapResponse).headers()["x-proxy-sourcemap"], /^generated-only/);
  if (engine === chromium) assert.ok(styleMaps.includes("global.css.map"), "Browser recognizes CSS map annotation");
  assert.equal(await page.evaluate(() => window.inlineRan), "https://github.com/source");
  assert.equal((await context.cookies()).find((cookie) => cookie.name === "logged_in")?.domain, ".6github.com");
  assert.deepEqual(errors, []);
  assert.deepEqual(failures, []);
  assert.ok(requests.includes("/assets/react.js") && requests.includes("/assets/lazy.js"));
  assert.equal(requests.filter((path) => path === "/_proxy/telemetry").length, 2);
  assert.ok(requests.includes("/_proxy/guest-navigation"));
  assert.ok(requests.includes("/owner/repo/overview-files/main"));
  assert.ok(requests.includes("/_proxy/image/camo.githubusercontent.com/images/readme.svg"));
  assert.ok(requests.includes("/assets/global.css.map"));
  assert.equal(requests.some((path) => path.includes("/app/assets/stylesheets/")), false);
  assert.equal(requests.includes("/_global-navigation/payloads.json"), false);
  await page.waitForFunction(() => document.querySelector('#readme img')?.naturalWidth > 0);
  assert.equal(await page.locator("#readme code").textContent(), "github.com");
  await page.goto("https://6github.com/owner/repo/blocked");
  await page.waitForFunction(() => document.querySelector("#result").textContent === "react-loaded:lazy-loaded:data-loaded");
  assert.equal(await page.evaluate(() => window.untrusted), undefined);
  assert.equal(await page.locator('script[type="importmap"]').nth(1).evaluate((element) => element.nonce), "");
  assert.ok(errors.length >= 2);
  console.log(`PASS ${engine.name()}: importmap/CSP/nonce/JS+CSS-SRI/CSS-source-map/inline-script/dynamic-import/AJAX/cookie-domain/local-telemetry/referrer-policy/guest-navigation/rendered-image; successful page has no console errors, unauthorized script/map blocked.`);
} finally { await browser?.close(); await runtime.dispose(); }
