// 使用本地 HTTP 源站验证真正的 workerd 行为，不访问 GitHub 或日志中的签名链接。
// node scripts/runtime-check.mjs <安装了 miniflare 的目录>
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { gzipSync } from "node:zlib";

const requireRuntime = createRequire(resolve(process.argv[2] || ".", "package.json"));
const { Miniflare } = requireRuntime("miniflare");
const { compatibilityDate } = JSON.parse(await readFile(new URL("../workers.manifest.json", import.meta.url), "utf8"));
const sourceText = "中文😀 https://github.com/owner/repo https://raw.githubusercontent.com/file\n";
const largeText = "A".repeat(65536) + "!\n" + sourceText;
const urlText = "https://external.example/path/github.com?name=github.com\n" +
  "https://raw.githubusercontent.com/path/githubusercontent.com?name=githubusercontent.com\n" +
  "wss://alive.github.com/socket?name=github.com\n";
const latin1 = Buffer.from([99, 97, 102, 233]);
const cssMap = { version: 3, file: "global-0123456789abcdef.css", names: [], mappings: "AAAA",
  sources: ["app/assets/stylesheets/bundles/global/index.scss"] };
const jsonEscaped = (main = false, assets = false) => JSON.stringify({
  external: 'https://external.example/?x=\\"github.com\\"&q=githubusercontent.com',
  main: `https://${main ? "6github.com" : "github.com"}/?x=\\"github.com\\"`,
  asset: `https://raw.${assets ? "6githubusercontent.com" : "githubusercontent.com"}/?x=\\"githubusercontent.com\\"`,
  next: "github.com",
});
const imageLine = '<img alt="a" src="https://avatars.githubusercontent.com/u/1" srcset="https://camo.githubusercontent.com/x 2x" class="c">' +
  '<img src="/owner/repo/raw/main/a.png" data-src="https://example.com/b.png"><a href="https://github.com/o/r">中文</a>\n';
const imagesHtml = imageLine.repeat(2000);
const imageExpected = ('<img alt="a" src="https://6github.com/_proxy/image/avatars.githubusercontent.com/u/1" srcset="https://6github.com/_proxy/image/camo.githubusercontent.com/x 2x" class="c">' +
  '<img src="https://6github.com/_proxy/image/raw.githubusercontent.com/owner/repo/main/a.png" data-src="https://example.com/b.png"><a href="https://6github.com/o/r">中文</a>\n').repeat(2000);
const calls = new Map();
let receivedPost = "";
let lastUrl = "";
const server = createServer(async (request, response) => {
  lastUrl = request.url;
  const path = new URL(request.url, "http://localhost").pathname;
  calls.set(path, (calls.get(path) || 0) + 1);
  if (path.endsWith(".css.map")) {
    assert.equal(request.headers["if-none-match"], undefined);
    const map = path.includes("complete") ? { ...cssMap, sourcesContent: ["body { color: green }"] } : cssMap;
    const bytes = gzipSync(JSON.stringify(map));
    response.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": "gzip",
      "Content-Length": bytes.length, ETag: '"source-map"', "Cache-Control": "public, max-age=31536000, immutable" });
    response.end(bytes); return;
  }
  if (path === "/image-gzip.svg") {
    assert.equal(request.headers.cookie, undefined);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="green"/></svg>';
    const bytes = gzipSync(svg);
    response.writeHead(200, { "Content-Type": "image/svg+xml", "Content-Encoding": "gzip", "Content-Length": bytes.length,
      ETag: '"image"', "Set-Cookie": "source_cookie=unused; Path=/" });
    response.end(bytes); return;
  }
  if (path === "/images.html") {
    // 每个图片多属性，覆盖原生 HTMLRewriter、SVG 自闭合 script/style 以及大量图片流式改写。
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end('<svg><script/><style/></svg>' + imagesHtml); return;
  }
  if (path === "/json-escaped") {
    response.writeHead(200, { "Content-Type": "application/json" });
    response.end(jsonEscaped()); return;
  }
  if (path === "/metadata304") {
    response.writeHead(304, { "Content-Type": "text/plain", ETag: '"origin"', "Last-Modified": "Mon, 12 Oct 2026 00:00:00 GMT" });
    response.end(); return;
  }
  if (path === "/latin1") {
    response.writeHead(200, { "Content-Type": "text/plain; charset=iso-8859-1", ETag: '"latin1"', "Content-Length": latin1.length });
    response.end(latin1); return;
  }
  if (path === "/url-parts") {
    response.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    response.end(urlText); return;
  }
  if (path === "/wss-csp") {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": "default-src 'self'; connect-src wss://alive.github.com/socket/" });
    response.end("wss://alive.github.com/socket"); return;
  }
  if (path === "/retry" && calls.get(path) === 1) {
    response.writeHead(503); response.end("retry"); return;
  }
  if (path === "/invalid" || path.startsWith("/github-production-release-asset/")) {
    response.writeHead(618); response.end("upstream rejected"); return;
  }
  if (path === "/post") {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    receivedPost = Buffer.concat(chunks).toString();
    response.end(receivedPost); return;
  }
  if (path === "/redirect") {
    response.writeHead(302, { Location: "https://github.com/owner/repo?sig=a%2Fb%2B&space=a+b" });
    response.end(); return;
  }
  const headers = { "Content-Type": "text/plain; charset=utf-8", ETag: '"origin"' };
  if (path === "/csp") {
    headers["Content-Security-Policy"] = "default-src 'self' data: https://fonts.example; script-src-elem https://github.githubassets.com";
  }
  if (path === "/range") {
    response.writeHead(206, { ...headers, "Content-Range": "bytes 0-5/100" });
    response.end("github"); return;
  }
  if (path === "/attachment" || path === "/gzip") {
    const bytes = gzipSync(sourceText);
    if (path === "/attachment") headers["Content-Disposition"] = 'attachment; filename="source.txt"';
    response.writeHead(200, { ...headers, "Content-Encoding": "gzip", "Content-Length": bytes.length });
    response.end(bytes); return;
  }
  response.writeHead(200, headers);
  response.end(path === "/large" ? largeText : sourceText);
});
await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
const port = server.address().port;

try {
  for (const [directory, mirror, rewrite] of [
    ["github.com", "6github.com", true],
    ["githubusercontent.com", "raw.6githubusercontent.com", false],
    ["githubusercontent.com", "raw.6githubusercontent.com", true],
  ]) {
    calls.clear();
    let source = await readFile(new URL(`../${directory}/worker.js`, import.meta.url), "utf8");
    source = source.replace("const UPSTREAM_METRICS_SAMPLE_RATE = 0.01;", "const UPSTREAM_METRICS_SAMPLE_RATE = 0;");
    if (directory === "githubusercontent.com" && rewrite) {
      source = source.replace("const REWRITE_ASSET_LINKS_IN_BODY = false;", "const REWRITE_ASSET_LINKS_IN_BODY = true;");
    }
    // 仅测试实例的 fetch 替换到本地源站，生产文件及用于诊断的源站 URL 不变。
    const localFetch = `
      const nativeFetch = globalThis.fetch.bind(globalThis);
      globalThis.fetch = (request, init) => {
        const url = new URL(request.url);
        url.protocol = "http:";
        url.hostname = "127.0.0.1";
        url.port = "${port}";
        return nativeFetch(new Request(url, request), init);
      };
    `;
    const runtime = new Miniflare({ modules: true, script: localFetch + source, compatibilityDate, cf: false });
    const fetchPath = (path, init) => runtime.dispatchFetch(`https://${mirror}${path}`, { redirect: "manual", ...init });
    const expected = (text) => {
      if (!rewrite) return text;
      text = text.replaceAll("raw.githubusercontent.com", "raw.6githubusercontent.com");
      return directory === "github.com" ? text.replaceAll("https://github.com/", "https://6github.com/") : text;
    };
    try {
      if (directory === "github.com") {
        const image = await fetchPath("/_proxy/image/camo.githubusercontent.com/image-gzip.svg", { headers: { Cookie: "logged_in=no" } });
        assert.equal(image.status, 200);
        assert.match(await image.text(), /^<svg.*green/);
        assert.equal(image.headers.get("ETag"), '"image"');
        assert.equal(image.headers.get("Set-Cookie"), null);
        assert.match(image.headers.get("Content-Security-Policy"), /sandbox/);
        const images = await fetchPath("/images.html");
        assert.equal(images.status, 200);
        assert.equal(await images.text(), '<svg><script/><style/></svg>' + imageExpected);
        const plain = await runtime.dispatchFetch(`http://${mirror}/owner/repo`, { redirect: "manual" });
        assert.equal(plain.status, 301);
        assert.equal(plain.headers.get("Location"), `https://${mirror}/owner/repo`);
        for (const complete of [false, true]) {
          const map = await runtime.dispatchFetch(`https://github-ghassets.6github.com/assets/${complete ? "complete" : "global"}.css.map`,
            { headers: { "If-None-Match": '"old-map"' } });
          assert.equal(map.status, 200);
          const parsed = await map.json();
          assert.deepEqual(parsed.sources, complete ? cssMap.sources : []);
          assert.equal(map.headers.get("ETag"), complete ? '"source-map"' : null);
          assert.equal(map.headers.get("X-Proxy-SourceMap")?.startsWith("generated-only") || false, !complete);
        }
      }
      for (const path of ["/plain", "/gzip", "/large", "/retry"]) {
        const response = await fetchPath(path);
        assert.equal(response.status, 200);
        assert.equal(await response.text(), expected(path === "/large" ? largeText : sourceText));
      }
      assert.equal(calls.get("/retry"), 2);
      const json = await fetchPath("/json-escaped");
      assert.deepEqual(await json.json(), JSON.parse(jsonEscaped(directory === "github.com", rewrite)));
      const head = await fetchPath("/plain", { method: "HEAD" });
      assert.equal(head.body, null);
      assert.equal(head.headers.get("ETag"), rewrite ? null : '"origin"');
      const conditional = await fetchPath("/metadata304", { headers: { "If-None-Match": '"origin"' } });
      assert.equal(conditional.status, 304);
      assert.equal(conditional.body, null);
      assert.equal(conditional.headers.get("ETag"), rewrite ? null : '"origin"');
      const attachment = await fetchPath("/attachment");
      assert.equal(attachment.headers.get("ETag"), '"origin"');
      assert.equal(attachment.headers.get("Content-Disposition"), 'attachment; filename="source.txt"');
      // Miniflare 的客户端会解压响应；这里比较原始文件字节内容。
      assert.equal(await attachment.text(), sourceText);
      const range = await fetchPath("/range", { headers: { Range: "bytes=0-5" } });
      assert.equal(range.status, 206);
      assert.equal(range.headers.get("Content-Range"), "bytes 0-5/100");
      assert.equal(await range.text(), "github");
      const invalid = await fetchPath("/invalid");
      assert.equal(invalid.status, 502);
      assert.equal(await invalid.text(), "Invalid upstream response");
      const expiredPath = "/github-production-release-asset/1/id?sv=2018-11-09&sp=r&sr=b&sig=private%2B%2F&se=2020-01-01T00%3A00%3A00Z";
      const expired = await runtime.dispatchFetch("https://release-assets.6githubusercontent.com" + expiredPath);
      assert.equal(expired.status, 410);
      assert.equal(expired.headers.get("Cache-Control"), "no-store");
      assert.match(await expired.text(), /下载链接已过期/);
      assert.equal(lastUrl, expiredPath);
      const redirect = await fetchPath("/redirect");
      assert.equal(redirect.status, 302);
      assert.equal(redirect.headers.get("Location"), "https://6github.com/owner/repo?sig=a%2Fb%2B&space=a+b");
      const post = await fetchPath("/post", { method: "POST", body: "original post bytes" });
      assert.equal(await post.text(), "original post bytes");
      assert.equal(receivedPost, "original post bytes");
      assert.equal(calls.get("/post"), 1);
      for (const headers of [{ Authorization: "Bearer placeholder" }, { Cookie: "user_session=placeholder" }]) {
        const denied = await fetchPath("/post", { method: "POST", body: "placeholder", headers });
        assert.equal(denied.status, 403);
        assert.equal(denied.headers.get("Cache-Control"), "no-store");
      }
      assert.equal(calls.get("/post"), 1);
      if (directory === "github.com") {
        assert.equal((await fetchPath("/%73ession", { method: "POST", body: "placeholder" })).status, 403);
        assert.equal(calls.has("/%73ession"), false);
      }
      const untouched = await fetchPath("/latin1");
      assert.deepEqual(Buffer.from(await untouched.arrayBuffer()), latin1);
      assert.equal(untouched.headers.get("Content-Type"), "text/plain; charset=iso-8859-1");
      assert.equal(untouched.headers.get("ETag"), '"latin1"');
      const urls = await fetchPath("/url-parts");
      let expectedUrls = rewrite ? urlText.replace("https://raw.githubusercontent.com/", "https://raw.6githubusercontent.com/") : urlText;
      if (directory === "github.com") expectedUrls = expectedUrls.replace("wss://alive.github.com/", "wss://alive.6github.com/");
      assert.equal(await urls.text(), expectedUrls);
      const wss = await fetchPath("/wss-csp");
      if (directory === "github.com") {
        assert.match(wss.headers.get("Content-Security-Policy"), /wss:\/\/alive\.6github\.com\/socket\//);
        assert.equal(await wss.text(), "wss://alive.6github.com/socket");
      } else {
        // 资源域保留上游 CSP（直接打开的文档仍受保护），只补充镜像等价来源。
        assert.equal(wss.headers.get("Content-Security-Policy"), "default-src 'self'; connect-src wss://alive.github.com/socket/ wss://alive.6github.com/socket/");
        assert.equal(await wss.text(), "wss://alive.github.com/socket");
      }
      const csp = await fetchPath("/csp");
      await csp.text();
      if (directory === "github.com") {
        assert.match(csp.headers.get("Content-Security-Policy"), /img-src 'self' data: https:\/\/fonts.example/);
        assert.match(csp.headers.get("Content-Security-Policy"), /script-src-elem[^;]+https:\/\/\*\.6github.com/);
      } else {
        assert.equal(csp.headers.get("Content-Security-Policy"),
          "default-src 'self' data: https://fonts.example; script-src-elem https://github.githubassets.com https://github-ghassets.6github.com");
      }
      console.log(`PASS workerd ${directory}, rewrite=${rewrite}: gzip/附件/长文本/重试/618/过期链接/跳转/匿名POST/凭据拒绝/Range/编码/URL/转义引号/HEAD/304/CSP/WSS`);
    } finally {
      await runtime.dispose();
    }
  }
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
