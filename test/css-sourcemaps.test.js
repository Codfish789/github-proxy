import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import worker from "../github.com/worker.js";

const url = "https://github-ghassets.6github.com/assets/global-58d1122073b19732-e10f90d75bef38f2.css.map";
// GitHub 当前公开发布的映射格式；原始 SCSS 路径在 CDN 上返回 404。
const stub = {
  version: 3, file: "global-58d1122073b19732.css",
  sources: ["app/assets/stylesheets/bundles/global/index.scss",
    "app/assets/stylesheets/components/deprecated/primer/utilities.scss",
    "app/assets/stylesheets/bundles/global/syntax-theme-prettylights.scss",
    "app/assets/stylesheets/bundles/global/syntax-theme-codemirror.scss"],
  names: [], mappings: "AAAA,mGCEA,uyBCEA,wHAYE,8qVCbF,mGAOE",
};
const encoder = new TextEncoder();
const headers = { "Content-Type": "application/json", "Cache-Control": "public, max-age=31536000, immutable",
  ETag: '"upstream-map"', "Last-Modified": "Wed, 14 Oct 2026 00:00:00 GMT", "Content-Digest": "original" };
async function withFetch(mock, action) {
  const original = globalThis.fetch;
  globalThis.fetch = mock;
  try { return await action(); } finally { globalThis.fetch = original; }
}
function stream(bytes, size) {
  let offset = 0;
  return new ReadableStream({ pull(controller) {
    if (offset === bytes.length) return controller.close();
    const end = Math.min(bytes.length, offset + size);
    controller.enqueue(bytes.subarray(offset, end)); offset = end;
  } });
}

test("CSS debug stubs fall back to generated CSS without fetching nonexistent original sources", async () => {
  const bytes = encoder.encode(JSON.stringify(stub));
  for (const size of [1, 13, 4096]) {
    let calls = 0;
    const response = await withFetch(async (request) => {
      calls++;
      assert.equal(request.url, url.replace("github-ghassets.6github.com", "github.githubassets.com"));
      return new Response(stream(bytes, size), { headers: { ...headers, "Content-Length": String(bytes.length) } });
    }, () => worker.fetch(new Request(url)));
    assert.equal(response.status, 200);
    const map = await response.json();
    assert.deepEqual({ ...map, x_6github: undefined }, {
      version: 3, file: stub.file, sources: [], names: [], mappings: "", x_6github: undefined,
    });
    assert.deepEqual(map.x_6github.originalSources, stub.sources);
    assert.match(response.headers.get("X-Proxy-SourceMap"), /^generated-only/);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    for (const name of ["Content-Length", "Content-Encoding", "ETag", "Last-Modified", "Content-Digest"]) {
      assert.equal(response.headers.has(name), false, name);
    }
    assert.equal(calls, 1);
  }
});

test("complete, external, mixed, indexed, invalid and oversized maps remain byte-for-byte intact", async () => {
  const bodies = [
    { ...stub, sourcesContent: stub.sources.map(() => "body { color: red }") },
    { ...stub, sourcesContent: [null, "", null, null] },
    { ...stub, sources: ["https://example.com/source.scss"] },
    { ...stub, sources: [stub.sources[0], "public.scss"] },
    { ...stub, sourceRoot: "https://example.com/" },
    { ...stub, sources: ["app/assets/stylesheets/../../private.scss"] },
    { ...stub, sections: [] }, { ...stub, version: 4 }, { ...stub, names: ["body"] },
    { ...stub, mappings: undefined }, { ...stub, sourcesContent: "invalid" },
    "not json", JSON.stringify(stub) + " ".repeat(70000),
  ];
  for (const input of bodies) {
    const text = typeof input === "string" ? input : JSON.stringify(input);
    const bytes = encoder.encode(text);
    const upstream = new Response(stream(bytes, 4096), { headers });
    const response = await withFetch(async () => upstream, () => worker.fetch(new Request(url)));
    assert.equal(response.body, upstream.body);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
    assert.equal(response.headers.get("ETag"), headers.ETag);
    assert.equal(response.headers.get("Cache-Control"), headers["Cache-Control"]);
    assert.equal(response.headers.get("X-Proxy-SourceMap"), null);
  }
  const bytes = Uint8Array.from([0xff, ...encoder.encode(JSON.stringify(stub))]);
  const response = await withFetch(async () => new Response(bytes, { headers }), () => worker.fetch(new Request(url)));
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
});

test("stylesheets, JS maps, asset errors, attachments and Range bypass debug-map repair", async () => {
  const body = JSON.stringify(stub);
  for (const [target, status, extra, requestHeaders] of [
    [url.replace(/-[a-f0-9]+\.css\.map$/, ".css"), 200, { "Content-Type": "text/css" }, {}],
    [url.replace(".css.map", ".js.map"), 200, {}, {}],
    [url, 404, {}, {}], [url, 206, { "Content-Range": "bytes 0-99/200" }, { Range: "bytes=0-99" }],
    [url, 200, { "Content-Disposition": "attachment; filename=source.map" }, {}],
    [url, 200, { "Content-Type": "application/json; charset=iso-8859-1" }, {}],
    [url, 200, {}, { Range: "bytes=0-99" }],
  ]) {
    const upstream = new Response(body, { status, headers: { ...headers, ...extra } });
    const response = await withFetch(async () => upstream, () => worker.fetch(new Request(target, { headers: requestHeaders })));
    assert.equal(response.status, status);
    assert.equal(response.body, upstream.body);
    assert.equal(await response.text(), body);
    assert.equal(response.headers.get("ETag"), headers.ETag);
    assert.equal(response.headers.has("X-Proxy-SourceMap"), false);
  }
  // CSS / JS 的尾部注释和正文必须保留，否则会破坏 HTML 中的 integrity 校验。
  for (const ext of ["css", "js"]) {
    const body = `/* https://github.com/source */\n/*# sourceMappingURL=global.css.map */`;
    const response = await withFetch(async () => new Response(body, { headers: {
      ...headers, "Content-Type": ext === "css" ? "text/css" : "application/javascript",
    } }), () => worker.fetch(new Request(`https://github-ghassets.6github.com/assets/global.${ext}`)));
    assert.equal(await response.text(), body);
    assert.equal(response.headers.get("ETag"), headers.ETag);
  }
});

test("conditional map requests refresh old mappings; HEAD and genuine missing SCSS keep HTTP semantics", async () => {
  await withFetch(async (request) => {
    assert.equal(request.headers.has("If-None-Match"), false);
    assert.equal(request.headers.has("If-Modified-Since"), false);
    return new Response(request.method === "HEAD" ? null : JSON.stringify(stub), { headers: { ...headers, "Content-Length": "500" } });
  }, async () => {
    for (const method of ["GET", "HEAD"]) {
      const response = await worker.fetch(new Request(url, { method, headers: {
        "If-None-Match": headers.ETag, "If-Modified-Since": headers["Last-Modified"],
      } }));
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      assert.equal(response.headers.has("ETag"), false);
      assert.equal(response.headers.has("Content-Length"), false);
      if (method === "HEAD") assert.equal(response.body, null); else await response.text();
    }
  });
  await withFetch(async () => new Response("Not Found", { status: 404 }), async () => {
    const response = await worker.fetch(new Request("https://github-ghassets.6github.com/assets/" + stub.sources[0]));
    assert.equal(response.status, 404);
    assert.equal(await response.text(), "Not Found");
  });
});

test("debug-map fallback is reversible and limited to GitHub's static asset host", async () => {
  let source = await readFile(new URL("../github.com/worker.js", import.meta.url), "utf8");
  source = source.replace("const FIX_INCOMPLETE_CSS_SOURCEMAPS = true;", "const FIX_INCOMPLETE_CSS_SOURCEMAPS = false;");
  const disabled = (await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`)).default;
  const body = JSON.stringify(stub);
  await withFetch(async () => new Response(body, { headers }), async () => {
    const response = await disabled.fetch(new Request(url, { headers: { "If-None-Match": headers.ETag } }));
    assert.equal(await response.text(), body);
    assert.equal(response.headers.get("ETag"), headers.ETag);
    for (const host of ["6github.com", "api.6github.com"]) {
      const response = await worker.fetch(new Request(url.replace("github-ghassets.6github.com", host)));
      assert.equal(await response.text(), body);
      assert.equal(response.headers.has("X-Proxy-SourceMap"), false);
    }
  });
});
