import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import mainWorker from "../github.com/worker.js";
import assetWorker from "../githubusercontent.com/worker.js";

const workers = [
  ["主站", mainWorker, "https://6github.com/octocat/repo"],
  ["资源", assetWorker, "https://raw.6githubusercontent.com/octocat/repo/main/file"],
];
const encoder = new TextEncoder();

async function withFetch(mock, callback) {
  const original = globalThis.fetch;
  globalThis.fetch = mock;
  try {
    return await callback();
  } finally {
    globalThis.fetch = original;
  }
}

async function configuredWorker(directory, replacements) {
  let source = await readFile(new URL(`../${directory}/worker.js`, import.meta.url), "utf8");
  for (const [name, value] of Object.entries(replacements)) {
    source = source.replace(new RegExp(`const ${name} = [^;]+;`), `const ${name} = ${value};`);
  }
  return (await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`)).default;
}

for (const [name, worker, url] of workers) {
  test(`${name}：异常上游状态不再触发 Response 构造异常，日志不含签名`, async (t) => {
    const warnings = [];
    t.mock.method(console, "warn", (value) => warnings.push(JSON.parse(value)));
    for (const status of [0, 103, 600, 618]) {
      let cancelled = false;
      const upstream = {
        status,
        headers: new Headers(),
        body: new ReadableStream({ cancel() { cancelled = true; } }),
      };
      const response = await withFetch(async () => upstream,
        () => worker.fetch(new Request(`${url}?sig=private-signature`)));
      assert.equal(response.status, 502);
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      assert.equal(await response.text(), "Invalid upstream response");
      assert.equal(cancelled, true);
      assert.equal(warnings.at(-1).status, status);
    }
    assert.equal(JSON.stringify(warnings).includes("private-signature"), false);
  });

  test(`${name}：WebSocket 101 响应保持对象及句柄不变`, async () => {
    const upstream = { status: 101, webSocket: {} };
    const response = await withFetch(async () => upstream, () => worker.fetch(new Request(url)));
    assert.equal(response, upstream);
  });

  test(`${name}：快速 502/503/504 仅重试一次，取消失败正文并保留请求`, async () => {
    for (const status of [502, 503, 504]) {
      let calls = 0;
      let cancelled = false;
      const response = await withFetch(async (request) => {
        calls += 1;
        assert.equal(request.redirect, "manual");
        assert.equal(request.headers.get("Range"), "bytes=0-5");
        if (calls === 1) return new Response(new ReadableStream({
          cancel() { cancelled = true; },
        }), { status });
        return new Response("bytes!", { status: 206, headers: { "Content-Range": "bytes 0-5/100" } });
      }, () => worker.fetch(new Request(url, { headers: { Range: "bytes=0-5" } })));
      assert.equal(calls, 2);
      assert.equal(cancelled, true);
      assert.equal(response.status, 206);
      assert.equal(await response.text(), "bytes!");
    }
  });

  test(`${name}：临时网络异常可恢复，持续失败最多回源两次`, async (t) => {
    t.mock.method(console, "warn", () => {});
    for (const recover of [true, false]) {
      let calls = 0;
      const response = await withFetch(async () => {
        if (++calls === 1 || !recover) throw new Error("connection reset");
        return new Response("recovered");
      }, () => worker.fetch(new Request(url)));
      assert.equal(calls, 2);
      assert.equal(response.status, recover ? 200 : 502);
    }
  });

  test(`${name}：不重试限流、挑战、普通客户端错误及写请求`, async (t) => {
    t.mock.method(console, "warn", () => {});
    for (const [status, headers, method] of [
      [429, {}, "GET"], [403, {}, "GET"], [404, {}, "GET"],
      [503, { "Retry-After": "30" }, "GET"],
      [503, { "X-RateLimit-Remaining": "0" }, "GET"],
      [503, { "cf-mitigated": "challenge" }, "GET"],
      [503, {}, "POST"], [503, {}, "PUT"],
    ]) {
      let calls = 0;
      const body = method === "GET" ? undefined : "original-payload";
      const response = await withFetch(async (request) => {
        calls += 1;
        if (body) assert.equal(await request.text(), body);
        return new Response("upstream-error", { status, headers });
      }, () => worker.fetch(new Request(url, { method, body })));
      assert.equal(calls, 1);
      assert.equal(response.status, status);
      assert.equal(await response.text(), "upstream-error");
    }
  });

  test(`${name}：HEAD 和 204/205/304 保持空正文及原状态`, async () => {
    for (const status of [200, 204, 205, 304]) {
      const response = await withFetch(async () => new Response(null, {
        status, headers: { "Content-Type": "text/plain", ETag: '"original"' },
      }), () => worker.fetch(new Request(url, { method: "HEAD" })));
      assert.equal(response.status, status);
      assert.equal(response.body, null);
      assert.equal(response.headers.get("ETag"), name === "主站" && [200, 304].includes(status) ? null : '"original"');
    }
  });

  test(`${name}：Host 白名单和原路径拦截保持有效`, async () => {
    const forbidden = await worker.fetch(new Request("https://example.org/path"));
    assert.equal(forbidden.status, 403);
    for (const path of ["/", "/LOGIN", "/owner/signup-file", "/copilot"]) {
      const response = await worker.fetch(new Request(new URL(path, url)));
      assert.equal(response.status, 302);
      assert.equal(response.headers.get("Location"), "https://help.6github.com/");
    }
  });
}

for (const [directory, url] of [
  ["github.com", workers[0][2]], ["githubusercontent.com", workers[1][2]],
]) {
  test(`${directory}：超时会取消回源，已开始的下载不会被响应头定时器截断`, async (t) => {
    t.mock.method(console, "warn", () => {});
    const worker = await configuredWorker(directory, { UPSTREAM_HEADER_TIMEOUT_MS: 15 });
    let calls = 0;
    let aborted = false;
    const timeoutResponse = await withFetch((request, { signal }) => new Promise((resolve, reject) => {
      calls += 1;
      signal.addEventListener("abort", () => { aborted = true; reject(new Error("aborted")); });
    }), () => worker.fetch(new Request(url)));
    assert.equal(timeoutResponse.status, 504);
    assert.equal(calls, 1);
    assert.equal(aborted, true);

    let signal;
    let source;
    const response = await withFetch(async (request, init) => {
      signal = init.signal;
      return new Response(new ReadableStream({ start(controller) { source = controller; } }), {
        headers: { "Content-Type": "application/octet-stream" },
      });
    }, () => worker.fetch(new Request(url)));
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(signal.aborted, false);
    source.enqueue(encoder.encode("download-completed"));
    source.close();
    assert.equal(await response.text(), "download-completed");
  });

  test(`${directory}：慢失败不再重试，客户端取消会中止回源`, async (t) => {
    t.mock.method(console, "warn", () => {});
    const worker = await configuredWorker(directory, { UPSTREAM_RETRY_WINDOW_MS: 1 });
    let calls = 0;
    const response = await withFetch(async () => {
      calls += 1;
      return new Response("busy", { status: 503 });
    }, () => worker.fetch(new Request(url)));
    assert.equal(response.status, 503);
    assert.equal(calls, 1);

    const controller = new AbortController();
    let signal;
    await withFetch((request, init) => {
      signal = init.signal;
      controller.abort();
      return Promise.reject(new Error("cancelled"));
    }, () => worker.fetch(new Request(url, { signal: controller.signal })));
    assert.equal(signal.aborted, true);
  });
}

test("正文流式改写跨任意字节边界保持域名、中文和 emoji 完整，且重复改写幂等", async () => {
  const input = [
    "中文🙂 https://github.com/a https://API.GITHUB.COM/a",
    "https://raw.githubusercontent.com/a https://raw.6githubusercontent.com/a",
    "https://github.githubassets.com/a https://githubassets.com/a",
    "https://66github.com/a https://raw.66githubusercontent.com/a",
    "https://notgithub.com/a https://github.com.example.org/a",
    "github.com. https:\\/\\/github.com/a",
  ].join("\n");
  const expected = [
    "中文🙂 https://6github.com/a https://API.6github.com/a",
    "https://raw.6githubusercontent.com/a https://raw.6githubusercontent.com/a",
    "https://github-ghassets.6github.com/a https://ghassets.6github.com/a",
    "https://6github.com/a https://raw.6githubusercontent.com/a",
    "https://notgithub.com/a https://github.com.example.org/a",
    "6github.com. https:\\/\\/6github.com/a",
  ].join("\n");
  for (const source of [input, expected]) {
    for (const size of [1, 2, 7, 64, 65536]) {
      const bytes = encoder.encode(source);
      let offset = 0;
      const response = await withFetch(async () => new Response(new ReadableStream({
        pull(controller) {
          if (offset >= bytes.length) return controller.close();
          controller.enqueue(bytes.slice(offset, offset += size));
        },
      }), { headers: { "Content-Type": "text/html; charset=utf-8" } }),
      () => mainWorker.fetch(new Request(workers[0][2])));
      assert.equal(await response.text(), expected, `chunk size ${size}`);
    }
  }
});

test("无需等待完整正文即可返回首块，取消下游会取消上游", { timeout: 2000 }, async () => {
  let source;
  let cancelled = false;
  const response = await withFetch(async () => new Response(new ReadableStream({
    start(controller) {
      source = controller;
      controller.enqueue(encoder.encode('<a href="https://github.com/a">'));
    },
    cancel() { cancelled = true; },
  }), { headers: { "Content-Type": "text/html" } }),
  () => mainWorker.fetch(new Request(workers[0][2])));
  const reader = response.body.getReader();
  const first = await reader.read();
  const decoder = new TextDecoder();
  let opening = decoder.decode(first.value, { stream: true });
  while (!opening.endsWith(">")) opening += decoder.decode((await reader.read()).value, { stream: true });
  assert.equal(opening, '<a href="https://6github.com/a">');
  assert.ok(source);
  await reader.cancel();
  assert.equal(cancelled, true);
});

test("超长连续文本不会无限缓冲或破坏内容", { timeout: 2000 }, async () => {
  let source;
  const longText = "a".repeat(65536);
  const response = await withFetch(async () => new Response(new ReadableStream({
    start(controller) { source = controller; controller.enqueue(encoder.encode(longText)); },
  }), { headers: { "Content-Type": "text/plain" } }),
  () => mainWorker.fetch(new Request(workers[0][2])));
  const reader = response.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), longText);
  source.enqueue(encoder.encode("github.com https://github.com/a"));
  source.close();
  let tail = "";
  for (let next; !(next = await reader.read()).done;) tail += new TextDecoder().decode(next.value);
  assert.equal(tail, "github.com https://6github.com/a");
});

test("主站静态资产、SSE、压缩二进制及带 Content-Range 的响应直接透传", async () => {
  for (const [url, headers] of [
    ["https://github-ghassets.6github.com/assets/app.js", { "Content-Type": "application/javascript" }],
    [workers[0][2], { "Content-Type": "text/event-stream" }],
    [workers[0][2], { "Content-Type": "application/octet-stream", "Content-Encoding": "gzip" }],
    [workers[0][2], { "Content-Type": "text/plain", "Content-Range": "bytes 0-9/100" }],
  ]) {
    const upstream = new Response("https://github.com/unchanged", { headers: { ...headers, ETag: '"original"' } });
    const response = await withFetch(async () => upstream, () => mainWorker.fetch(new Request(url)));
    assert.equal(response.body, upstream.body);
    assert.equal(response.headers.get("ETag"), '"original"');
    assert.equal(await response.text(), "https://github.com/unchanged");
  }
});

test("Release 签名的编码、Range 和压缩流保持不变", async () => {
  const query = "?sig=abc%2Bdef%2Fghi%3D&se=2026-10-09T03%3A00%3A00Z&file=a+b&double=%253D";
  const response = await withFetch(async (request) => {
    assert.equal(request.url, `https://release-assets.githubusercontent.com/release/asset${query}`);
    assert.equal(request.headers.get("Range"), "bytes=10-");
    assert.equal(request.headers.get("If-Range"), '"download-version"');
    assert.equal(request.headers.get("Accept-Encoding"), "gzip, br");
    return new Response(new Uint8Array([1, 2, 3]), {
      status: 206,
      headers: { "Content-Encoding": "gzip", "Content-Range": "bytes 10-12/100", ETag: '"download-version"' },
    });
  }, () => assetWorker.fetch(new Request(`https://release-assets.6githubusercontent.com/release/asset${query}`, {
    headers: { Range: "bytes=10-", "If-Range": '"download-version"', "Accept-Encoding": "gzip, br" },
  })));
  assert.equal(response.status, 206);
  assert.equal(response.headers.get("Content-Encoding"), "gzip");
  assert.equal(response.headers.get("ETag"), '"download-version"');
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), new Uint8Array([1, 2, 3]));
});

test("可选资源正文改写开启时，空响应和分段下载仍然有效", async () => {
  const worker = await configuredWorker("githubusercontent.com", { REWRITE_ASSET_LINKS_IN_BODY: true });
  for (const status of [204, 205, 304]) {
    const response = await withFetch(async () => new Response(null, {
      status, headers: { "Content-Type": "text/plain" },
    }), () => worker.fetch(new Request(workers[1][2])));
    assert.equal(response.status, status);
    assert.equal(response.body, null);
  }
  const partial = await withFetch(async () => new Response("githubusercontent.com", {
    status: 206, headers: { "Content-Type": "text/plain", "Content-Range": "bytes 0-20/100" },
  }), () => worker.fetch(new Request(workers[1][2])));
  assert.equal(await partial.text(), "githubusercontent.com");
});

test("改写正文清除失效元数据，CORS 缓存始终区分 Origin 并保留 Vary 星号", async () => {
  for (const vary of ["Accept-Encoding", "*"]) {
    const response = await withFetch(async () => new Response("https://github.com/a", {
      headers: {
        "Content-Type": "text/plain", "Content-Length": "20", "Content-Encoding": "gzip",
        ETag: '"source"', "Last-Modified": "Wed, 01 Jan 2025 00:00:00 GMT",
        "Content-Digest": "sha-256=:invalid:", Vary: vary,
      },
    }), () => mainWorker.fetch(new Request(workers[0][2])));
    for (const header of ["Content-Length", "Content-Encoding", "ETag", "Last-Modified", "Content-Digest"]) {
      assert.equal(response.headers.has(header), false, header);
    }
    assert.equal(response.headers.get("Vary"), vary === "*" ? "*" : "Accept-Encoding, Origin");
    assert.equal(await response.text(), "https://6github.com/a");
  }
});

test("上游正文中途断流继续报错，不伪装成完整下载", async (t) => {
  const warnings = [];
  t.mock.method(console, "warn", (line) => warnings.push(JSON.parse(line)));
  let source;
  const response = await withFetch(async () => new Response(new ReadableStream({
    start(controller) {
      source = controller;
      controller.enqueue(encoder.encode("first chunk "));
    },
  }), { headers: { "Content-Type": "text/plain" } }),
  () => mainWorker.fetch(new Request(workers[0][2])));
  const reader = response.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), "first chunk ");
  source.error(new Error("upstream disconnected"));
  await assert.rejects(reader.read(), /upstream disconnected/);
  assert.equal(warnings.at(-1).reason, "body-stream");
});
