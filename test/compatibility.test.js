import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import mainWorker from "../github.com/worker.js";
import assetWorker from "../githubusercontent.com/worker.js";

const encoder = new TextEncoder();
const mainUrl = "https://6github.com/owner/repo";
const assetUrl = "https://raw.6githubusercontent.com/owner/repo/file";

async function configured(directory, replacements = {}) {
  let source = await readFile(new URL(`../${directory}/worker.js`, import.meta.url), "utf8");
  for (const [name, value] of Object.entries({ UPSTREAM_METRICS_SAMPLE_RATE: "0", ...replacements })) {
    source = source.replace(new RegExp(`const ${name} = [^;]+;`), () => `const ${name} = ${value};`);
  }
  return (await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`)).default;
}

async function withFetch(mock, callback) {
  const original = globalThis.fetch;
  globalThis.fetch = mock;
  try { return await callback(); } finally { globalThis.fetch = original; }
}

function chunks(bytes, size) {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      controller.enqueue(bytes.subarray(offset, offset += size));
    },
  });
}

for (const [name, directory, url, overrides] of [
  ["主站", "github.com", mainUrl, {}],
  ["可选资源改写", "githubusercontent.com", assetUrl, { REWRITE_ASSET_LINKS_IN_BODY: "true" }],
]) {
  test(`${name}：跨块仅修改 URL 主机，保留路径、查询、片段、userinfo 和外部地址`, async () => {
    const worker = await configured(directory, overrides);
    const host = directory === "github.com" ? "github.com" : "raw.githubusercontent.com";
    const mirror = directory === "github.com" ? "6github.com" : "raw.6githubusercontent.com";
    const cases = [
      [`https://external.example/path/${host}?name=${host}#${host}`, `https://external.example/path/${host}?name=${host}#${host}`],
      [`https://${host}/path/${host}?sig=a%2Fb%2B&name=${host}#${host}`, `https://${mirror}/path/${host}?sig=a%2Fb%2B&name=${host}#${host}`],
      [`https://${host}:secret@external.example/path/${host}`, `https://${host}:secret@external.example/path/${host}`],
      [`https://user:pass@${host}:443/path/${host}`, `https://user:pass@${mirror}:443/path/${host}`],
      [`//${host}/file?value=${host}`, `//${mirror}/file?value=${host}`],
      [`https:\\/\\/${host}\\/file?value=${host}`, `https:\\/\\/${mirror}\\/file?value=${host}`],
      [`/owner/${host}?value=${host}`, `/owner/${host}?value=${host}`],
      [`ssh://external.example/path/${host}`, `ssh://external.example/path/${host}`],
      [`https://${host}.example.org/${host}`, `https://${host}.example.org/${host}`],
      [`https://[::1]/${host}`, `https://[::1]/${host}`],
      [`${host}.`, `${host}.`],
      [`${host}:443/path/${host}`, `${host}:443/path/${host}`],
      [`<img src=https://${host}/file?value=${host}>`, `<img src=https://${host}/file?value=${host}>`],
    ];
    if (directory === "github.com") cases.push(["wss://alive.github.com/socket?name=github.com", "wss://alive.6github.com/socket?name=github.com"]);
    const input = cases.map(([value]) => `"${value}"`).join("\n") + "\n中文😀";
    const expected = cases.map(([, value]) => `"${value}"`).join("\n") + "\n中文😀";
    for (const size of [1, 2, 7, 31, 4096]) {
      const response = await withFetch(async () => new Response(chunks(encoder.encode(input), size), {
        headers: { "Content-Type": "application/json; charset=utf-8" },
      }), () => worker.fetch(new Request(url)));
      assert.equal(await response.text(), expected, `chunk size ${size}`);
    }
  });

  test(`${name}：非 UTF-8 字节和元数据透传；声明 UTF-8 的正文仍改写`, async () => {
    const worker = await configured(directory, overrides);
    const bytes = Uint8Array.from([99, 97, 102, 233, 0xff, ...encoder.encode(" https://raw.githubusercontent.com/file")]);
    for (const charset of ["iso-8859-1", "GB18030", '"Shift_JIS"', "utf-16le", "unsupported", "utf-8; charset=latin1"]) {
      const upstream = new Response(bytes, { headers: {
        "Content-Type": `text/plain; charset=${charset}`,
        "Content-Length": String(bytes.length), ETag: '"original"',
        "Content-Digest": "original-digest",
      } });
      const response = await withFetch(async () => upstream, () => worker.fetch(new Request(url)));
      assert.equal(response.body, upstream.body);
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
      assert.equal(response.headers.get("Content-Type"), `text/plain; charset=${charset}`);
      assert.equal(response.headers.get("ETag"), '"original"');
      assert.equal(response.headers.get("Content-Length"), String(bytes.length));
      assert.equal(response.headers.get("Content-Digest"), "original-digest");
    }
    for (const charset of ['"UTF-8"', "utf8", "us-ascii"]) {
      const response = await withFetch(async () => new Response("https://raw.githubusercontent.com/file", {
        headers: { "Content-Type": `text/plain; charset=${charset}` },
      }), () => worker.fetch(new Request(url)));
      assert.equal(await response.text(), "https://raw.6githubusercontent.com/file");
    }
  });
}

test("默认资源代理保留非 UTF-8 字节，无额外正文处理", async () => {
  const bytes = Uint8Array.from([99, 97, 102, 233]);
  const upstream = new Response(bytes, { headers: { "Content-Type": "text/plain; charset=iso-8859-1" } });
  const response = await withFetch(async () => upstream, () => assetWorker.fetch(new Request(assetUrl)));
  assert.equal(response.body, upstream.body);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
});

test("长 URL 的路径及时输出，异常长 authority 不无限缓冲，后续普通链接仍改写", async () => {
  const first = "https://external.example/" + "A".repeat(65536) + "/github.com?name=github.com";
  let controller;
  let cancelled = false;
  const upstream = new Response(new ReadableStream({
    start(value) { controller = value; controller.enqueue(encoder.encode(first)); },
    cancel() { cancelled = true; },
  }), { headers: { "Content-Type": "text/plain" } });
  const response = await withFetch(async () => upstream, () => mainWorker.fetch(new Request(mainUrl)));
  const reader = response.body.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), first);
  controller.enqueue(encoder.encode("\nhttps://" + "A".repeat(4096) + "/github.com\nhttps://github.com/a\n"));
  assert.equal(new TextDecoder().decode((await reader.read()).value), "\nhttps://" + "A".repeat(4096) + "/github.com\nhttps://6github.com/a\n");
  await reader.cancel();
  assert.equal(cancelled, true);
});

test("CSP 为显式指令补充 WSS 等价来源，保留协议、端口、路径及独立策略", async () => {
  const original = "default-src 'self'; connect-src wss://alive.github.com:443/socket/ https://external.example/github.com, connect-src wss://*.github.com";
  const response = await withFetch(async () => new Response("wss://alive.github.com/socket", { headers: {
    "Content-Type": "text/html", "Content-Security-Policy": original,
    "Content-Security-Policy-Report-Only": "connect-src wss://alive.github.com/socket/",
  } }), () => mainWorker.fetch(new Request(mainUrl)));
  assert.equal(await response.text(), "wss://alive.6github.com/socket");
  const csp = response.headers.get("Content-Security-Policy");
  assert.match(csp, /wss:\/\/alive\.github\.com:443\/socket\//);
  assert.match(csp, /wss:\/\/alive\.6github\.com:443\/socket\//);
  assert.match(csp, /https:\/\/external\.example\/github\.com/);
  assert.match(csp.split(",")[1], /wss:\/\/\*\.6github\.com/);
  assert.match(response.headers.get("Content-Security-Policy-Report-Only"), /wss:\/\/alive\.6github\.com\/socket\//);
  const again = await withFetch(async () => new Response("", { headers: { "Content-Security-Policy": csp } }),
    () => mainWorker.fetch(new Request(mainUrl)));
  assert.equal(again.headers.get("Content-Security-Policy"), csp);
});

for (const [name, worker, url] of [["主站", mainWorker, mainUrl], ["资源", assetWorker, assetUrl]]) {
  test(`${name}：凭据请求在回源前拒绝，偏好 Cookie、匿名 POST 和签名参数正常`, async () => {
    let calls = 0;
    await withFetch(async (request) => {
      calls += 1;
      assert.equal(request.headers.has("Authorization"), false);
      if (request.method === "POST") assert.equal(await request.text(), "anonymous original bytes");
      return new Response("public content");
    }, async () => {
      for (const headers of [
        { Authorization: "Bearer placeholder" }, { Authorization: "" },
        { "Proxy-Authorization": "Basic placeholder" }, { "X-GitHub-OTP": "placeholder" },
        { "X-Auth-Token": "placeholder" }, { "X-API-Key": "placeholder" },
        { Cookie: "color_mode=light; user_session=placeholder" },
        { Cookie: "__Host-user_session_same_site=placeholder" },
        { Cookie: "gist_user_session=placeholder" }, { Cookie: "private_mode_user_session=placeholder" },
        { Cookie: "logged_in=yes" }, { Cookie: "dotcom_user=placeholder" },
      ]) {
        const response = await worker.fetch(new Request(url, { method: "POST", body: "placeholder", headers }));
        assert.equal(response.status, 403);
        assert.equal(response.headers.get("Cache-Control"), "no-store");
      }
      for (const query of ["access_token=placeholder", "TOKEN=placeholder", "client_secret=placeholder", "password=placeholder"]) {
        assert.equal((await worker.fetch(new Request(url + "?" + query))).status, 403);
      }
      assert.equal(calls, 0);
      const anonymous = await worker.fetch(new Request(url + "?sig=a%2Fb%2B&jwt=public-signature&se=2099", {
        method: "POST", body: "anonymous original bytes",
        headers: { Cookie: "_gh_sess=temporary; color_mode=dark; logged_in=no; tz=Asia%2FShanghai" },
      }));
      assert.equal(anonymous.status, 200);
      assert.equal(calls, 1);
    });
  });
}

test("认证入口包含编码路径时也不回源，仓库里的同名文件正常", async () => {
  let calls = 0;
  await withFetch(async () => { calls += 1; return new Response("public file"); }, async () => {
    for (const host of ["6github.com", "api.6github.com"]) {
      for (const path of ["/session", "/sessions", "/join", "/password_reset", "/oauth/authorize", "/%73ession", "/%6Cogin"]) {
        const response = await mainWorker.fetch(new Request(`https://${host}${path}`, { method: "POST", body: "placeholder" }));
        assert.equal(response.status, 403, path);
      }
    }
    assert.equal(calls, 0);
    assert.equal((await mainWorker.fetch(new Request(mainUrl + "/blob/main/session"))).status, 200);
    assert.equal((await assetWorker.fetch(new Request(assetUrl + "/session"))).status, 200);
    assert.equal(calls, 2);
  });
});

for (const [directory, url] of [["github.com", mainUrl], ["githubusercontent.com", assetUrl]]) {
  test(`${directory}：所有上游 5xx 和非标准状态均有脱敏诊断，普通 500/530 不重试`, async (t) => {
    const worker = await configured(directory, { UPSTREAM_RETRY_DELAY_MS: "0" });
    const logs = [];
    t.mock.method(console, "warn", (value) => logs.push(JSON.parse(value)));
    for (const status of [500, 530, 618]) {
      let calls = 0;
      const upstream = { status, headers: new Headers({
        "CF-Cache-Status": "MISS", "Content-Type": "text/html; charset=utf-8",
        "Retry-After": "private-marker", "X-RateLimit-Remaining": "0", "cf-mitigated": "challenge",
        "Set-Cookie": "private-value", "Location": "https://external.example/private-value",
      }), body: null };
      const response = await withFetch(async () => { calls += 1; return upstream; },
        () => worker.fetch(new Request(url + "?sig=private-value")));
      assert.equal(response.status, status === 618 ? 502 : status);
      assert.equal(calls, 1);
      const log = logs.at(-1);
      assert.equal(log.status, status);
      assert.equal(log.responseStatus, response.status);
      assert.equal(log.reason, status === 618 ? "invalid-status" : "http");
      assert.equal(log.attempts, 1);
      assert.ok(log.elapsedMs >= 0);
      assert.equal(log.cacheStatus, "MISS");
      assert.equal(log.contentType, "text/html");
      assert.equal(log.retryAfterPresent, true);
      assert.equal(log.rateLimitExhausted, true);
      assert.equal(log.challenge, true);
    }
    assert.equal(logs.length, 3);
    const network = await withFetch(async () => { throw new Error("private-network-error"); },
      () => worker.fetch(new Request(url)));
    assert.equal(network.status, 502);
    assert.equal(logs.at(-1).status, null);
    assert.equal(logs.at(-1).responseStatus, 502);
    assert.equal(logs.at(-1).reason, "network");
    assert.equal(logs.at(-1).attempts, 2);
    assert.equal(/private|cookie|Location|sig=/.test(JSON.stringify(logs)), false);
  });
}
