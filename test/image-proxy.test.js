import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import worker from "../github.com/worker.js";

const base = "https://6github.com/_proxy/image/";
const bytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
async function withFetch(mock, action) {
  const native = globalThis.fetch; globalThis.fetch = mock;
  try { return await action(); } finally { globalThis.fetch = native; }
}
const headers = { "Content-Type": "image/png", "Cache-Control": "public, max-age=300", ETag: '"image"',
  "Content-Length": String(bytes.length), "Set-Cookie": "upstream_cookie=unused; Path=/" };

test("image gateway preserves bytes/cache/signatures, strips cookies and forwards image conditionals only", async () => {
  const suffix = "camo.githubusercontent.com/hash/file?sig=a%2Fb%2B&space=a+b";
  await withFetch(async (request) => {
    assert.equal(request.url, "https://" + suffix);
    assert.equal(request.headers.has("Cookie"), false);
    assert.equal(request.headers.has("Referer"), false);
    assert.equal(request.headers.has("X-Untrusted"), false);
    assert.equal(request.headers.get("Range"), "bytes=0-7");
    assert.equal(request.headers.get("If-Range"), '"image"');
    return new Response(bytes, { status: 206, headers: { ...headers, "Content-Range": "bytes 0-7/8" } });
  }, async () => {
    const response = await worker.fetch(new Request(base + suffix, { headers: { Cookie: "logged_in=no; _gh_sess=anonymous",
      Referer: "https://6github.com/owner/repo", "X-Untrusted": "unused", Range: "bytes=0-7", "If-Range": '"image"' } }));
    assert.equal(response.status, 206);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
    assert.equal(response.headers.get("ETag"), '"image"');
    assert.equal(response.headers.get("Content-Range"), "bytes 0-7/8");
    assert.equal(response.headers.get("Set-Cookie"), null);
    assert.match(response.headers.get("Content-Security-Policy"), /default-src 'none'.*sandbox/);
    assert.equal(response.headers.get("X-Proxy-Mode"), "image");
  });
});

test("image gateway never fetches unknown hosts, loopback, userinfo, encoded host aliases or credentials", async () => {
  await withFetch(async () => { assert.fail("Forbidden image target reached upstream"); }, async () => {
    for (const host of ["127.0.0.1", "[::1]", "example.com", "camo.githubusercontent.com.example.com", "evil@camo.githubusercontent.com",
      "camo.githubusercontent.com:8080", "camo%2egithubusercontent.com", "camo.6githubusercontent.com", "private-user-images.githubusercontent.com"]) {
      assert.equal((await worker.fetch(new Request(base + host + "/image.png"))).status, 400, host);
    }
    assert.equal((await worker.fetch(new Request(base + "raw.githubusercontent.com/a?token=secret"))).status, 403);
    assert.equal((await worker.fetch(new Request(base + "avatars.githubusercontent.com/u/1", { headers: { Authorization: "Bearer placeholder" } }))).status, 403);
    assert.equal((await worker.fetch(new Request(base + "avatars.githubusercontent.com/u/1", { headers: { Cookie: "user_session=placeholder" } }))).status, 403);
    assert.equal((await worker.fetch(new Request(base + "camo.githubusercontent.com/a", { method: "POST", body: "unused" }))).status, 405);
  });
});

test("allowed image redirects stay inside the gateway, external redirects and non-image bodies fail", async () => {
  let calls = 0;
  await withFetch(async () => ++calls === 1 ? new Response(null, { status: 302, headers: { Location: "https://avatars.githubusercontent.com/u/1" } }) :
    new Response(bytes, { headers }), async () => {
    const response = await worker.fetch(new Request(base + "camo.githubusercontent.com/a"));
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
    assert.equal(calls, 2);
    assert.equal(response.headers.has("Location"), false);
  });
  for (const location of ["https://127.0.0.1/a", "https://example.com/a", "http://camo.githubusercontent.com/a", "https://x:secret@camo.githubusercontent.com/a"]) {
    await withFetch(async () => new Response(null, { status: 302, headers: { Location: location } }), async () => {
      assert.equal((await worker.fetch(new Request(base + "camo.githubusercontent.com/a"))).status, 502);
    });
  }
  await withFetch(async () => new Response("<html>not an image</html>", { headers: { "Content-Type": "text/html" } }), async () => {
    const response = await worker.fetch(new Request(base + "raw.githubusercontent.com/a"));
    assert.equal(response.status, 502); assert.equal(response.headers.get("Cache-Control"), "no-store");
  });
});

test("HEAD and 304 image responses keep validators and an empty body", async () => {
  await withFetch(async () => new Response(null, { status: 304, headers: { ETag: '"image"' } }), async () => {
    const response = await worker.fetch(new Request(base + "raw.githubusercontent.com/a", { headers: { "If-None-Match": '"image"' } }));
    assert.equal(response.status, 304); assert.equal(response.body, null); assert.equal(response.headers.get("ETag"), '"image"');
  });
  await withFetch(async () => new Response(null, { headers }), async () => {
    const response = await worker.fetch(new Request(base + "avatars0.githubusercontent.com/u/1", { method: "HEAD" }));
    assert.equal(response.status, 200); assert.equal(response.body, null); assert.equal(response.headers.get("Content-Length"), "8");
  });
});

test("HTML and JSON avatars/README URLs use the same image endpoint; downloads and videos remain resource URLs", async () => {
  const html = '<img src="https://camo.githubusercontent.com/a?x=1&amp;v=2" data-src="https://avatars.6githubusercontent.com/u/1">' +
    '<picture><source srcset="https://camo.githubusercontent.com/a 1x, https://camo.githubusercontent.com/b 2x"></picture>' +
    '<video src="https://raw.githubusercontent.com/owner/repo/main/video.mp4" poster="/owner/repo/raw/main/poster.png">' +
    '<source src="https://raw.githubusercontent.com/owner/repo/main/video.mp4"></video>' +
    '<a href="https://raw.githubusercontent.com/owner/repo/main/file.txt">download</a>' +
    '<script type="application/json">{"avatarUrl":"https://avatars.githubusercontent.com/u/1","camo":"https://camo.githubusercontent.com/a"}</script>';
  await withFetch(async () => new Response(html, { headers: { "Content-Type": "text/html" } }), async () => {
    const response = await worker.fetch(new Request("https://6github.com/owner/repo")); const output = await response.text();
    assert.ok(output.includes(base + "camo.githubusercontent.com/a?x=1&amp;v=2"));
    assert.ok(output.includes(base + "avatars.githubusercontent.com/u/1"));
    assert.ok(output.includes(base + "raw.githubusercontent.com/owner/repo/main/poster.png"));
    assert.ok(output.includes('src="https://raw.6githubusercontent.com/owner/repo/main/video.mp4"'));
    assert.ok(output.includes('href="https://raw.6githubusercontent.com/owner/repo/main/file.txt"'));
    assert.match(response.headers.get("Cache-Control"), /no-store/);
  });
  const source = (await readFile(new URL("../github.com/worker.js", import.meta.url), "utf8"))
    .replace("const ENABLE_SAME_ORIGIN_IMAGES = true;", "const ENABLE_SAME_ORIGIN_IMAGES = false;");
  const disabled = (await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`)).default;
  await withFetch(async () => new Response(html, { headers: { "Content-Type": "text/html" } }), async () => {
    assert.equal((await (await disabled.fetch(new Request("https://6github.com/owner/repo"))).text()).includes("/_proxy/image/"), false);
  });
});

test("old document validators are dropped while image and static-resource validators remain", async () => {
  const calls = [];
  await withFetch(async (request) => { calls.push(request); return new Response("ok", { headers: { "Content-Type": "text/html" } }); }, async () => {
    await worker.fetch(new Request("https://6github.com/owner/repo", { headers: { Accept: "text/html,application/xhtml+xml", "If-None-Match": '"old"', "If-Modified-Since": "Mon, 12 Oct 2026 00:00:00 GMT" } }));
    await worker.fetch(new Request("https://github-ghassets.6github.com/assets/app.js", { headers: { Accept: "*/*", "If-None-Match": '"asset"' } }));
    assert.equal(calls[0].headers.has("If-None-Match"), false);
    assert.equal(calls[0].headers.has("If-Modified-Since"), false);
    assert.equal(calls[1].headers.get("If-None-Match"), '"asset"');
  });
});

test("asynchronous overview-files root array rewrites richText and bypasses stale validators", async () => {
  const html = '<img src="https://camo.githubusercontent.com/hash/file.svg"><code>https://camo.githubusercontent.com/example</code>';
  const data = [{ name: "README.md", richText: html, rawText: html }];
  await withFetch(async (request) => {
    assert.equal(request.headers.has("If-None-Match"), false);
    return new Response(JSON.stringify(data), { headers: { "Content-Type": "application/json" } });
  }, async () => {
    const response = await worker.fetch(new Request("https://6github.com/owner/repo/overview-files/main", {
      headers: { Accept: "application/json", "If-None-Match": '"old-json"' },
    }));
    const output = await response.json();
    assert.ok(output[0].richText.includes(base + "camo.githubusercontent.com/hash/file.svg"));
    assert.ok(output[0].richText.includes('<code>https://camo.githubusercontent.com/example</code>'));
    assert.equal(output[0].rawText, html);
    assert.match(response.headers.get("Cache-Control"), /no-store/);
  });
});
