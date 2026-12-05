import assert from "node:assert/strict";
import test from "node:test";
import worker from "../github.com/worker.js";

async function rewrite(data, size = 4096, escaped = false) {
  const native = globalThis.fetch;
  let body = JSON.stringify(data);
  if (escaped) body = body.replaceAll("<", "\\u003c").replaceAll("/", "\\/");
  const bytes = new TextEncoder().encode(body); let offset = 0;
  globalThis.fetch = async () => new Response(new ReadableStream({ pull(controller) {
    if (offset === bytes.length) return controller.close();
    const end = Math.min(bytes.length, offset + size); controller.enqueue(bytes.subarray(offset, end)); offset = end;
  } }), { headers: { "Content-Type": "application/json" } });
  try { const response = await worker.fetch(new Request("https://6github.com/owner/repo")); return await response.json(); }
  finally { globalThis.fetch = native; }
}
const payload = (richText) => ({ payload: { codeViewRepoRoute: { overview: { overviewFiles: [{ richText }] } } } });
const rich = (data) => data.payload.codeViewRepoRoute.overview.overviewFiles[0].richText;

test("rendered README attributes use mirrors while code, comments, labels and URL suffixes remain unchanged", async () => {
  const html = `<a href="https://github.com/owner/repo?q=github.com">github.com</a>
    <img src='https://camo.githubusercontent.com/hash?sig=a%2Fb%2B' title='src="https://github.com/example"'>
    <img srcset="https://avatars.githubusercontent.com/u/1?s=40 1x, https://avatars.githubusercontent.com/u/1?s=80 2x">
    <video poster=//raw.githubusercontent.com/owner/repo/main/image.png></video>
    <pre><code>&lt;img src="https://github.com/example"&gt; https://github.com/example</code></pre>
    <!-- <img src="https://github.com/comment"> -->
    <script>const example='<img src="https://github.com/code">';</script>
    <a href="https://external.example/github.com?q=github.com">external</a>`;
  const expected = html.replace('href="https://github.com/owner', 'href="https://6github.com/owner')
    .replace("https://camo.githubusercontent.com/hash", "https://6github.com/_proxy/image/camo.githubusercontent.com/hash")
    .replaceAll("https://avatars.githubusercontent.com/u/1", "https://6github.com/_proxy/image/avatars.githubusercontent.com/u/1")
    .replace("//raw.githubusercontent.com/owner", "https://6github.com/_proxy/image/raw.githubusercontent.com/owner");
  for (const size of [1, 2, 17, 65536]) {
    assert.equal(rich(await rewrite(payload(html), size)), expected);
    assert.equal(rich(await rewrite(payload(html), size, true)), expected);
  }
});

test("only recognized rendered fields change, source values and unrelated richText are protected", async () => {
  const html = '<img src="https://raw.githubusercontent.com/a">';
  const data = { richText: html, rawLines: [html], content: { blob: { richText: html } },
    payload: { blob: { richText: html, rawLines: [html], rawText: html }, overviewFiles: [{ richText: html }] } };
  const output = await rewrite(data, 1);
  assert.equal(output.richText, html);
  assert.deepEqual(output.rawLines, [html]);
  assert.deepEqual(output.content, data.content);
  assert.equal(output.payload.blob.rawText, html);
  assert.deepEqual(output.payload.blob.rawLines, [html]);
  assert.equal(output.payload.blob.richText, '<img src="https://6github.com/_proxy/image/raw.githubusercontent.com/a">');
  assert.equal(output.payload.overviewFiles[0].richText, output.payload.blob.richText);
});

test("oversized richText passes through and the following ordinary URL is still rewritten", async () => {
  const html = "x".repeat(530000) + '<img src="https://github.com/a">';
  const data = { payload: { blob: { richText: html } }, next: "https://github.com/owner/repo" };
  const output = await rewrite(data, 4096);
  assert.equal(output.payload.blob.richText, html);
  assert.equal(output.next, "https://6github.com/owner/repo");
});
