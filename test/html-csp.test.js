import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import worker from "../github.com/worker.js";

const encoder = new TextEncoder();
const map = JSON.stringify({ imports: { react: "https://github.githubassets.com/assets/react.js" } });
const hash = (content, algorithm = "sha256") => `'${algorithm}-${createHash(algorithm).update(content.replace(/\r\n?/g, "\n")).digest("base64")}'`;

async function responseFor(html, csp, size = 4096, extra = {}) {
  const fetch = globalThis.fetch;
  const bytes = encoder.encode(html);
  let offset = 0;
  globalThis.fetch = async () => new Response(new ReadableStream({ pull(controller) {
    if (offset === bytes.length) return controller.close();
    const end = Math.min(bytes.length, offset + size);
    controller.enqueue(bytes.subarray(offset, end)); offset = end;
  } }), { headers: { "Content-Type": "text/html", ...(csp ? { "Content-Security-Policy": csp } : {}), ...extra } });
  try { return await worker.fetch(new Request("https://6github.com/owner/repo")); }
  finally { globalThis.fetch = fetch; }
}

test("hashed importmap is rewritten only after verifying its original CSP authority", async () => {
  for (const size of [1, 2, 17, 4096]) {
    const response = await responseFor(`<script type="importmap">${map}</script><script src="https://github.githubassets.com/assets/main.js" integrity="sha256-original"></script>`, `script-src https://github.githubassets.com ${hash(map)}`, size);
    const html = await response.text();
    const nonce = html.match(/<script type="importmap" nonce="([^"]+)"/)[1];
    assert.match(response.headers.get("Content-Security-Policy"), new RegExp(`'nonce-${nonce.replace(/[+]/g, "\\+")}'`));
    assert.ok(html.includes("https://github-ghassets.6github.com/assets/react.js"));
    assert.ok(html.includes('integrity="sha256-original"'));
    assert.equal(response.headers.get("Content-Security-Policy").includes("'unsafe-inline'"), false);
    assert.match(response.headers.get("Cache-Control"), /no-transform/);
    assert.match(response.headers.get("X-Proxy-Version"), /^2026-10-15\.1\./);
  }
});

test("untrusted maps, stricter independent policies and report-only policies stay blocked", async () => {
  for (const [csp, extra] of [
    ["script-src 'none'", {}],
    [`script-src ${hash("unrelated")}`, {}],
    [`script-src ${hash(map)}; script-src-elem 'self'`, {}],
    [`script-src ${hash(map)}, default-src 'none'`, {}],
    [`script-src ${hash(map)}`, { "Content-Security-Policy-Report-Only": "script-src 'none'" }],
  ]) {
    const response = await responseFor(`<script type="importmap">${map}</script>`, csp, 1, extra);
    const html = await response.text();
    assert.equal(html, `<script type="importmap">${map}</script>`);
    assert.equal(html.includes(' nonce="'), false);
  }
});

test("nonce, SHA-384, SHA-512 and unsafe-inline-only source policies retain their semantics", async () => {
  for (const csp of ["script-src 'nonce-origin'", `default-src ${hash(map, "sha384")}`, `script-src-elem ${hash(map, "sha512")}`, "script-src 'unsafe-inline'"]) {
    const response = await responseFor(`<script nonce="origin" type="importmap">${map}</script>`, csp, 7);
    const html = await response.text();
    assert.ok(html.includes("https://github-ghassets.6github.com/assets/react.js"));
    if (csp.includes("unsafe-inline")) assert.equal(response.headers.get("Content-Security-Policy").includes("'nonce-"), false);
  }
});

test("executable inline scripts/styles remain byte-identical and embedded JSON uses JSON escaping", async () => {
  const script = 'const url = "https://github.com/a"; /* github.com */';
  const style = '.x { background: url("https://github.com/a"); }';
  const data = JSON.stringify({ external: 'https://external.example/?x="github.com"&v=github.com', local: "https://github.com/a" });
  const response = await responseFor(`<script>${script}</script><style>${style}</style><script type="application/json">${data}</script><!-- <script type="importmap">${map}</script> -->`, `script-src ${hash(script)}; style-src ${hash(style)}`, 1);
  const html = await response.text();
  assert.ok(html.includes(`<script>${script}</script>`));
  assert.ok(html.includes(`<style>${style}</style>`));
  assert.ok(html.includes(JSON.stringify({ external: 'https://external.example/?x="github.com"&v=github.com', local: "https://6github.com/a" })));
  assert.ok(html.includes(`<!-- <script type="importmap">${map}</script> -->`));
});

test("oversized or unterminated importmaps pass through without being blessed or buffered without bound", async () => {
  const long = JSON.stringify({ padding: "a".repeat(70000), imports: { react: "https://github.githubassets.com/a.js" } });
  const response = await responseFor(`<script type="importmap">${long}</script>`, `script-src ${hash(long)}`, 71);
  assert.equal(await response.text(), `<script type="importmap">${long}</script>`);
  const truncated = await responseFor(`<script type="importmap">${map}`, `script-src ${hash(map)}`, 1);
  assert.equal(await truncated.text(), `<script type="importmap">${map}`);
});

test("meta CSP also participates in importmap proof and is rewritten with the same response nonce", async () => {
  const allowed = await responseFor(`<meta http-equiv="Content-Security-Policy" content="script-src ${hash(map)}"><script type="importmap">${map}</script>`, null, 7);
  assert.ok((await allowed.text()).includes("https://github-ghassets.6github.com/assets/react.js"));
  const denied = await responseFor(`<meta http-equiv="Content-Security-Policy" content="script-src 'none'"><script type="importmap">${map}</script>`, null, 7);
  assert.ok((await denied.text()).includes(`<script type="importmap">${map}</script>`));
});

test("malformed nonce/hash tokens do not turn an unsafe-inline-only policy into a restrictive policy", async () => {
  const response = await responseFor(`<script type="importmap">${map}</script>`, "script-src 'unsafe-inline' 'nonce-!' 'sha256-!'", 1);
  assert.ok((await response.text()).includes("https://github-ghassets.6github.com/assets/react.js"));
  assert.equal((response.headers.get("Content-Security-Policy").match(/'nonce-/g) || []).length, 1);
});
