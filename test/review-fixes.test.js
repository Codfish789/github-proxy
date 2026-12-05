import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import mainWorker from "../github.com/worker.js";
import assetWorker from "../githubusercontent.com/worker.js";

const encoder = new TextEncoder();
const mainUrl = "https://6github.com/owner/repo";
const assetUrl = "https://raw.6githubusercontent.com/owner/repo/main/file";
const workers = [["主站", mainWorker, mainUrl], ["资源", assetWorker, assetUrl]];

async function configuredWorker(directory, replacements) {
  let source = await readFile(new URL(`../${directory}/worker.js`, import.meta.url), "utf8");
  for (const [name, value] of Object.entries(replacements)) {
    source = source.replace(new RegExp(`const ${name} = [^;]+;`), `const ${name} = ${value};`);
  }
  return (await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`)).default;
}

async function withFetch(mock, callback) {
  const original = globalThis.fetch;
  globalThis.fetch = mock;
  try { return await callback(); } finally { globalThis.fetch = original; }
}

function chunked(chunks) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
      controller.close();
    },
  });
}

test("长文本后接标点、换行或引号保持完整，超长 token 跨块时不被部分改写", async () => {
  for (const delimiter of ["!", "\n", '"']) {
    const chunks = ["A".repeat(65536) + delimiter, "B".repeat(254), "github.com! ", "https://git", "hub.com/中文"];
    const response = await withFetch(async () => new Response(chunked(chunks), { headers: { "Content-Type": "text/html" } }),
      () => mainWorker.fetch(new Request(mainUrl)));
    assert.equal(await response.text(), chunks.join("").replace("https://github.com/", "https://6github.com/"));
  }
});

test("文本附件逐字节透传，保留压缩、长度、摘要和校验器；inline 页面仍改写", async () => {
  const optional = await configuredWorker("githubusercontent.com", { REWRITE_ASSET_LINKS_IN_BODY: "true" });
  for (const [, worker, url] of [...workers, ["可选资源", optional, assetUrl]]) {
    for (const disposition of ['attachment; filename="code.js"', "AtTaChMeNt ; filename*=UTF-8''code.js"]) {
      const bytes = new Uint8Array([...encoder.encode("https://github.com/ https://raw.githubusercontent.com/"), 0xff, 0xfe]);
      const headers = { "Content-Type": "application/javascript", "Content-Disposition": disposition,
        "Content-Encoding": "gzip", "Content-Length": String(bytes.length), ETag: '"original"',
        "Last-Modified": "Tue, 01 Jan 2030 00:00:00 GMT", "Content-Digest": "sha-256=:original:", "Accept-Ranges": "bytes" };
      const upstream = new Response(bytes, { headers });
      const response = await withFetch(async () => upstream, () => worker.fetch(new Request(url)));
      assert.equal(response.body, upstream.body);
      for (const [name, value] of Object.entries(headers)) assert.equal(response.headers.get(name), value);
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
    }
  }
  const inline = await withFetch(async () => new Response("https://github.com/", {
    headers: { "Content-Type": "text/html", "Content-Disposition": "inline" },
  }), () => mainWorker.fetch(new Request(mainUrl)));
  assert.equal(await inline.text(), "https://6github.com/");
});

async function patchedCsp(policy, name = "Content-Security-Policy") {
  const response = await withFetch(async () => new Response(null, { status: 204, headers: { [name]: policy } }),
    () => mainWorker.fetch(new Request(mainUrl)));
  return response.headers.get(name);
}

function directives(policy) {
  return policy.split(";").filter((part) => part.trim()).map((part) => part.trim().split(/\s+/));
}

test("CSP 新增具体指令继承 default-src，原 nonce、第三方地址及路径保持不变", async () => {
  const nonce = "'nonce-abc.github.com'";
  const external = "https://fonts.example/github.com";
  const csp = await patchedCsp(`default-src 'self' data: ${external} ${nonce} https://github.githubassets.com/path/github.com https://*.githubassets.com`);
  const parsed = new Map(directives(csp).map(([name, ...sources]) => [name, sources]));
  for (const name of ["default-src", "font-src", "img-src", "connect-src"]) {
    for (const source of ["'self'", "data:", external, nonce, "https://github-ghassets.6github.com/path/github.com", "https://*.6github.com"]) {
      assert.ok(parsed.get(name).includes(source), `${name} 缺少 ${source}`);
    }
  }
  assert.equal(parsed.has("script-src"), false);
  assert.equal(csp.includes("nonce-abc.6github.com"), false);
  assert.equal(csp.includes("fonts.example/6github.com"), false);
  assert.equal(csp.includes("*-ghassets"), false);
});

test("CSP 显式 script-src-elem、大小写、重复指令和 none 语义正确，重复补丁幂等", async () => {
  const original = "default-src 'none'; SCRIPT-SRC-ELEM 'none'; script-src-elem https://ignored.example; style-src-elem 'self'; script-src 'nonce-abc' 'sha256-abc'";
  const csp = await patchedCsp(original);
  const parsed = directives(csp);
  assert.deepEqual(parsed[0], ["default-src", "'none'"]);
  assert.ok(parsed[1].includes("https://*.6github.com"));
  assert.equal(parsed[1].includes("'none'"), false);
  assert.deepEqual(parsed[2], ["script-src-elem", "https://ignored.example"]);
  assert.ok(csp.includes("'nonce-abc' 'sha256-abc'"));
  assert.equal(await patchedCsp(csp), csp);
});

test("CSP 多策略及 Report-Only 分别补齐，原本未限制的资源类型不被新增限制", async () => {
  const csp = await patchedCsp("default-src data:, default-src https://other.example", "Content-Security-Policy-Report-Only");
  const policies = csp.split(",");
  assert.equal(policies.length, 2);
  for (const [index, inherited] of [[0, "data:"], [1, "https://other.example"]]) {
    for (const name of ["img-src", "font-src", "connect-src"]) {
      assert.ok(directives(policies[index]).find(([key]) => key === name).includes(inherited));
    }
  }
  assert.equal(await patchedCsp("frame-ancestors 'none'; report-uri /csp"), "frame-ancestors 'none'; report-uri /csp");
});

for (const [name, worker, url] of workers) {
  test(`${name}：重定向覆盖三类源域，签名参数、已有镜像及外部域保持正确`, async () => {
    const query = "?sig=a%2Fb%2Bc%3D&path=github.com%2Ffile&space=a+b&double=%252F";
    for (const [source, expected] of [
      ["https://github.com/a", "https://6github.com/a"],
      ["https://api.github.com/a", "https://api.6github.com/a"],
      ["https://githubusercontent.com/a", "https://6githubusercontent.com/a"],
      ["https://release-assets.githubusercontent.com/a", "https://release-assets.6githubusercontent.com/a"],
      ["https://githubassets.com/a", "https://ghassets.6github.com/a"],
      ["//github.githubassets.com/a", "https://github-ghassets.6github.com/a"],
      ["https://raw.6githubusercontent.com/a", "https://raw.6githubusercontent.com/a"],
      ["https://6github.com/a", "https://6github.com/a"],
      ["https://github.com.example.org/a", "https://github.com.example.org/a"],
      ["http://[github.com/broken", "http://[github.com/broken"],
      ["/relative", new URL("/relative", url).href],
    ]) {
      const response = await withFetch(async () => new Response(null, { status: 302, headers: { Location: source + query } }),
        () => worker.fetch(new Request(url)));
      assert.equal(response.headers.get("Location"), expected + query);
      assert.equal(response.status, 302);
    }
  });

  test(`${name}：618 仅在已知 Release 格式明确过期时返回 410，其他情况保持通用防护`, async (t) => {
    const warnings = [];
    t.mock.method(console, "warn", (value) => warnings.push(JSON.parse(value)));
    const base = "https://release-assets.6githubusercontent.com/github-production-release-asset/1/id";
    const query = "sv=2018-11-09&sr=b&sp=r&sig=private-signature%2F%2B&se=";
    const old = "2020-01-01T00%3A00%3A00Z";
    for (const [target, expected] of [
      [base + "?" + query + old, 410],
      [base + "?" + query + "2020-01-01T00%253A00%253A00Z", 410],
      [base + "?" + query + "2999-01-01T00%3A00%3A00Z", 502],
      [base + "?" + query + "2020-02-30T00%3A00%3A00Z", 502],
      [base + "?" + query + "%ZZ", 502],
      [base + "?" + query + old + "&se=" + old, 502],
      [base + "?se=" + old, 502],
      [base.replace("release-assets.", "raw.") + "?" + query + old, 502],
      [base.replace("github-production-release-asset", "other") + "?" + query + old, 502],
    ]) {
      let calls = 0;
      let cancelled = false;
      const response = await withFetch(async (request) => {
        calls += 1;
        assert.equal(new URL(request.url).search, new URL(target).search);
        return { status: 618, headers: new Headers(), body: new ReadableStream({ cancel() { cancelled = true; } }) };
      }, () => worker.fetch(new Request(target)));
      assert.equal(calls, 1);
      assert.equal(cancelled, true);
      assert.equal(response.status, expected);
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      const body = await response.text();
      assert.equal(body.includes("下载链接已过期"), expected === 410);
      assert.equal(body.includes("private-signature"), false);
      assert.equal(warnings.at(-1).reason, expected === 410 ? "expired-release-link" : "invalid-status");
    }
    assert.equal(JSON.stringify(warnings).includes("private-signature"), false);
    const stillAccepted = await withFetch(async () => new Response("valid upstream bytes"),
      () => worker.fetch(new Request(base + "?" + query + old)));
    assert.equal(stillAccepted.status, 200);
    assert.equal(await stillAccepted.text(), "valid upstream bytes");
    const head = await withFetch(async () => ({ status: 618, headers: new Headers() }),
      () => worker.fetch(new Request(base + "?" + query + old, { method: "HEAD" })));
    assert.equal(head.status, 410);
    assert.equal(head.body, null);
  });
}

for (const directory of ["github.com", "githubusercontent.com"]) {
  test(`${directory}：抽样指标包含响应头耗时、重试恢复和缓存信息，不含凭据`, async (t) => {
    const logs = [];
    t.mock.method(console, "info", (value) => logs.push(JSON.parse(value)));
    t.mock.method(console, "warn", () => {});
    const worker = await configuredWorker(directory, { UPSTREAM_METRICS_SAMPLE_RATE: "1", UPSTREAM_RETRY_DELAY_MS: "0" });
    const url = (directory === "github.com" ? mainUrl : assetUrl) + "?sig=private-signature";
    let calls = 0;
    const response = await withFetch(async () => ++calls === 1 ? new Response("retry", { status: 503 }) : new Response("okay", {
      headers: { "CF-Cache-Status": "HIT", Age: "12", "Content-Type": "text/plain; charset=utf-8", "Set-Cookie": "secret=cookie" },
    }), () => worker.fetch(new Request(url, { headers: { Cookie: "_gh_sess=private-cookie" } })));
    await response.text();
    assert.equal(logs.length, 1);
    assert.equal(logs[0].event, "proxy_upstream_metrics");
    assert.equal(logs[0].attempts, 2);
    assert.equal(logs[0].recovered, true);
    assert.equal(logs[0].cacheStatus, "HIT");
    assert.equal(logs[0].ageSeconds, 12);
    assert.equal(logs[0].contentType, "text/plain");
    assert.equal(logs[0].status, 200);
    assert.equal(logs[0].upstreamStatus, 200);
    assert.ok(logs[0].elapsedMs >= 0);
    assert.equal(/private|cookie|token/.test(JSON.stringify(logs)), false);
    const failure = await withFetch(async () => { throw new Error("private-error"); }, () => worker.fetch(new Request(url)));
    assert.equal(failure.status, 502);
    assert.equal(logs.at(-1).upstreamStatus, null);
    assert.equal(logs.at(-1).recovered, false);
    assert.equal(logs.at(-1).reason, "network");
    const disabled = await configuredWorker(directory, { UPSTREAM_METRICS_SAMPLE_RATE: "0" });
    await withFetch(async () => new Response("okay"), () => disabled.fetch(new Request(url)));
    assert.equal(logs.length, 2);
  });
}

test("可选资源改写支持跨块 UTF-8、域名边界和已有镜像链接，并保留 SSE", async () => {
  const worker = await configuredWorker("githubusercontent.com", { REWRITE_ASSET_LINKS_IN_BODY: "true" });
  const input = "中文😀 https://raw.githubusercontent.com/a https://raw.6githubusercontent.com/a notgithubusercontent.com githubusercontent.com.example.org https://github.com/a";
  const bytes = encoder.encode(input);
  const expected = input.replace("https://raw.githubusercontent.com/", "https://raw.6githubusercontent.com/");
  for (const size of [1, 7, 65536]) {
    const chunks = [];
    for (let i = 0; i < bytes.length; i += size) chunks.push(bytes.subarray(i, i + size));
    const response = await withFetch(async () => new Response(chunked(chunks), { headers: { "Content-Type": "text/plain" } }),
      () => worker.fetch(new Request(assetUrl)));
    assert.equal(await response.text(), expected);
  }
  const upstream = new Response(input, { headers: { "Content-Type": "text/event-stream", ETag: '"original"' } });
  const sse = await withFetch(async () => upstream, () => worker.fetch(new Request(assetUrl)));
  assert.equal(sse.body, upstream.body);
  assert.equal(sse.headers.get("ETag"), '"original"');
  assert.equal(await sse.text(), input);
});

test("可选资源正文无需等待上游结束，取消下游可及时取消上游", async () => {
  const worker = await configuredWorker("githubusercontent.com", { REWRITE_ASSET_LINKS_IN_BODY: "true" });
  let cancelled = false;
  const upstream = new Response(new ReadableStream({
    start(controller) { controller.enqueue(encoder.encode("https://raw.githubusercontent.com/file\n")); },
    cancel() { cancelled = true; },
  }), { headers: { "Content-Type": "text/plain" } });
  const response = await withFetch(async () => upstream, () => worker.fetch(new Request(assetUrl)));
  const reader = response.body.getReader();
  const first = await reader.read();
  assert.equal(new TextDecoder().decode(first.value), "https://raw.6githubusercontent.com/file\n");
  await reader.cancel();
  assert.equal(cancelled, true);
});
