import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import worker from "../github.com/worker.js";

async function withFetch(mock, action) {
  const native = globalThis.fetch;
  globalThis.fetch = mock;
  try { return await action(); } finally { globalThis.fetch = native; }
}
const url = "https://6github.com/owner/repo";
const telemetry = "https://6github.com/_proxy/telemetry";
const html = '<meta name="octolytics-url" content="https://collector.github.com/github/collect">' +
  '<meta name="BROWSER-STATS-URL" content="https://api.github.com/_private/browser/stats">' +
  '<meta name="unrelated-url" content="https://github.com/owner/repo">' +
  '<script>window.example="https://collector.github.com/github/collect"</script>';

test("public HTML routes only known analytics metadata to the local sink across stream chunks", async () => {
  const bytes = new TextEncoder().encode(html);
  for (const size of [1, 17, 4096]) {
    let offset = 0;
    const response = await withFetch(async () => new Response(new ReadableStream({ pull(controller) {
      if (offset === bytes.length) return controller.close();
      const end = Math.min(bytes.length, offset + size);
      controller.enqueue(bytes.subarray(offset, end)); offset = end;
    } }), { headers: { "Content-Type": "text/html" } }), () => worker.fetch(new Request(url)));
    const body = await response.text();
    assert.equal((body.match(/content="\/_proxy\/telemetry"/g) || []).length, 2);
    assert.ok(body.includes('<meta name="unrelated-url" content="https://6github.com/owner/repo">'));
    assert.ok(body.includes('<script>window.example="https://collector.github.com/github/collect"</script>'));
  }
});

test("local telemetry POST never reaches upstream and credential restrictions still apply", async () => {
  await withFetch(async () => { assert.fail("Unexpected upstream request"); }, async () => {
    const response = await worker.fetch(new Request(telemetry, { method: "POST", body: "anonymous metrics" }));
    assert.equal(response.status, 204);
    assert.equal(response.body, null);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.match(response.headers.get("X-Proxy-Version"), /^2026-10-15\.1\./);
    for (const headers of [{ Authorization: "Bearer placeholder" }, { Cookie: "user_session=placeholder" }]) {
      assert.equal((await worker.fetch(new Request(telemetry, { method: "POST", headers }))).status, 403);
    }
    assert.equal((await worker.fetch(new Request(telemetry + "?token=placeholder", { method: "POST" }))).status, 403);
  });
});

test("ordinary endpoints, methods and subdomains keep upstream error status", async () => {
  let calls = 0;
  await withFetch(async () => { calls += 1; return new Response('{"error":"Not Found"}', {
    status: 404, headers: { "Content-Type": "application/json" },
  }); }, async () => {
    for (const request of [new Request(telemetry), new Request(telemetry, { method: "HEAD" }),
      new Request("https://api.6github.com/_proxy/telemetry", { method: "POST" }),
      new Request("https://6github.com/_global-navigation/payloads.json")]) {
      const response = await worker.fetch(request);
      assert.equal(response.status, 404);
      if (request.method !== "HEAD") assert.deepEqual(await response.json(), { error: "Not Found" });
    }
  });
  assert.equal(calls, 4);
});

test("telemetry opt-out is reversible and does not rewrite content from resource subdomains", async () => {
  let source = await readFile(new URL("../github.com/worker.js", import.meta.url), "utf8");
  source = source.replace("const DISABLE_UPSTREAM_TELEMETRY = true;", "const DISABLE_UPSTREAM_TELEMETRY = false;");
  const enabled = (await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`)).default;
  await withFetch(async () => new Response(html, { headers: { "Content-Type": "text/html" } }), async () => {
    const original = await enabled.fetch(new Request(url));
    assert.ok((await original.text()).includes('content="https://collector.6github.com/github/collect"'));
    const resource = await worker.fetch(new Request("https://raw.6githubusercontent.com/owner/repo/index.html"));
    assert.equal((await resource.text()).includes('content="/_proxy/telemetry"'), false);
  });
});

test("CSP meta takes precedence over a conflicting analytics name", async () => {
  const response = await withFetch(async () => new Response('<meta http-equiv="Content-Security-Policy" name="octolytics-url" content="script-src \'none\'">', {
    headers: { "Content-Type": "text/html" },
  }), () => worker.fetch(new Request(url)));
  const body = await response.text();
  assert.equal(body.includes("/_proxy/telemetry"), false);
  assert.ok(body.includes("script-src"));
});

test("legacy referrer policy is tightened without weakening existing restrictions", async () => {
  for (const [value, expected] of [["no-referrer-when-downgrade", "strict-origin-when-cross-origin"],
    ["no-referrer-when-downgrade, no-referrer", "strict-origin-when-cross-origin, no-referrer"],
    ["same-origin", "same-origin"], ["no-referrer", "no-referrer"]]) {
    const response = await withFetch(async () => new Response("ok", { headers: { "Referrer-Policy": value } }),
      () => worker.fetch(new Request(url)));
    assert.equal(response.headers.get("Referrer-Policy"), expected);
  }
});
