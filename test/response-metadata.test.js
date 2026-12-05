import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

for (const [directory, mirror, optional] of [
  ["github.com", "6github.com", false],
  ["githubusercontent.com", "raw.6githubusercontent.com", false],
  ["githubusercontent.com", "raw.6githubusercontent.com", true],
]) {
  let source = await readFile(new URL(`../${directory}/worker.js`, import.meta.url), "utf8");
  if (optional) source = source.replace("const REWRITE_ASSET_LINKS_IN_BODY = false;", "const REWRITE_ASSET_LINKS_IN_BODY = true;");
  source = source.replace("const UPSTREAM_METRICS_SAMPLE_RATE = 0.01;", "const UPSTREAM_METRICS_SAMPLE_RATE = 0;");
  const worker = (await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`)).default;
  const rewriting = directory === "github.com" || optional;

  test(`${directory} optional=${optional}: GET/HEAD/known-text 304 expose consistent body metadata`, async () => {
    const fetch = globalThis.fetch;
    try {
      for (const [status, extra, eligible] of [
        [200, {}, true], [304, {}, true], [304, { "Content-Type": "" }, false],
        [200, { "Content-Type": "application/octet-stream" }, false],
        [200, { "Content-Type": "text/plain; charset=iso-8859-1" }, false],
        [200, { "Content-Disposition": 'attachment; filename="source.txt"' }, false],
        [206, { "Content-Range": "bytes 0-15/100" }, false],
        [200, { "Content-Type": "text/event-stream" }, false],
      ]) {
        for (const method of ["GET", "HEAD"]) {
          globalThis.fetch = async () => new Response(status === 304 || method === "HEAD" ? null : "github.com data!", {
            status, headers: {
              "Content-Type": "text/plain", "Content-Length": "16", ETag: '"source"',
              "Last-Modified": "Mon, 12 Oct 2026 00:00:00 GMT", "Accept-Ranges": "bytes",
              "Content-Digest": "sha-256=:placeholder:", ...extra,
            },
          });
          const response = await worker.fetch(new Request(`https://${mirror}/owner/repo`, { method }));
          assert.equal(response.status, status);
          if (method === "HEAD" || status === 304) assert.equal(response.body, null);
          for (const header of ["Content-Length", "ETag", "Last-Modified", "Accept-Ranges", "Content-Digest"]) {
            assert.equal(response.headers.has(header), !(rewriting && eligible), `${status} ${method} ${header} ${JSON.stringify(extra)}`);
          }
          await response.text();
        }
      }
    } finally { globalThis.fetch = fetch; }
  });
}
