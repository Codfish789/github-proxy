import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import mainWorker from "../github.com/worker.js";
import assetWorker from "../githubusercontent.com/worker.js";
import { analyzeRows } from "../scripts/analyze-logs.mjs";

async function withFetch(mock, callback) {
  const original = globalThis.fetch;
  globalThis.fetch = mock;
  try { return await callback(); } finally { globalThis.fetch = original; }
}

test("明文 HTTP 跳转到 HTTPS 且不回源", async () => {
  let calls = 0;
  await withFetch(async () => { calls += 1; return new Response("x"); }, async () => {
    for (const [worker, url] of [[mainWorker, "http://6github.com/owner/repo?q=1"], [assetWorker, "http://raw.6githubusercontent.com/o/r/main/a.sh"]]) {
      const get = await worker.fetch(new Request(url));
      assert.equal(get.status, 301);
      assert.equal(get.headers.get("Location"), url.replace("http://", "https://"));
      const post = await worker.fetch(new Request(url, { method: "POST", body: "x" }));
      assert.equal(post.status, 308);
    }
  });
  assert.equal(calls, 0);
});

test("资源 Worker 保留 camo SVG 的 CSP 沙箱并补充镜像来源", async () => {
  const response = await withFetch(async () => new Response("<svg><script>alert(1)</script></svg>", { headers: {
    "Content-Type": "image/svg+xml",
    "Content-Security-Policy": "default-src 'none'; img-src data:; style-src 'unsafe-inline'; frame-ancestors https://github.com https://*.githubassets.com",
  } }), () => assetWorker.fetch(new Request("https://camo.6githubusercontent.com/abc/def")));
  const csp = response.headers.get("Content-Security-Policy");
  assert.match(csp, /^default-src 'none'; img-src data:; style-src 'unsafe-inline'; /);
  assert.match(csp, /frame-ancestors https:\/\/github\.com https:\/\/\*\.githubassets\.com https:\/\/6github\.com https:\/\/\*\.6github\.com$/);
});

test("带凭据 CORS 仅授予 HTTPS 主镜像来源", async () => {
  const preflight = (origin) => mainWorker.fetch(new Request("https://api.6github.com/repos", {
    method: "OPTIONS", headers: { Origin: origin, "Access-Control-Request-Method": "GET" },
  }));
  const upstream = async () => new Response(null, { status: 204, headers: { "Access-Control-Allow-Origin": "*" } });
  await withFetch(upstream, async () => {
    assert.equal((await preflight("https://6github.com")).headers.get("Access-Control-Allow-Credentials"), "true");
    assert.equal((await preflight("https://gist.6github.com")).headers.get("Access-Control-Allow-Origin"), "https://gist.6github.com");
    for (const origin of ["http://6github.com", "https://camo.6githubusercontent.com", "https://6github.com:8443", "https://evil.example"]) {
      const response = await preflight(origin);
      assert.equal(response.headers.get("Access-Control-Allow-Credentials"), null, origin);
      assert.notEqual(response.headers.get("Access-Control-Allow-Origin"), origin, origin);
    }
  });
});

test("帮助页主机误路由到主 Worker 时不会无限跳转", async () => {
  let fetched = 0;
  const response = await withFetch(async () => { fetched += 1; return new Response("help", { headers: { "Content-Type": "text/plain" } }); },
    () => mainWorker.fetch(new Request("https://help.6github.com/")));
  assert.notEqual(response.headers.get("Location"), "https://help.6github.com/");
  assert.equal(fetched, 1);
  const root = await mainWorker.fetch(new Request("https://6github.com/"));
  assert.equal(root.headers.get("Location"), "https://help.6github.com/");
});

test("公开 Raw/头像/图片回源启用边缘缓存，其他请求不启用", async () => {
  const seen = [];
  await withFetch(async (request, init) => {
    seen.push([new URL(request.url).hostname, request.method, init?.cf?.cacheEverything === true]);
    return new Response("ok", { headers: { "Content-Type": "image/png" } });
  }, async () => {
    await assetWorker.fetch(new Request("https://raw.6githubusercontent.com/o/r/main/install.sh"));
    await assetWorker.fetch(new Request("https://raw.6githubusercontent.com/o/r/main/install.sh", { method: "POST", body: "x" }));
    await assetWorker.fetch(new Request("https://raw.6githubusercontent.com/o/r/main/a", { headers: { Cookie: "pref=1" } }));
    await assetWorker.fetch(new Request("https://objects.6githubusercontent.com/o/r/file.zip"));
    await mainWorker.fetch(new Request("https://6github.com/_proxy/image/avatars.githubusercontent.com/u/1?v=4"));
    await mainWorker.fetch(new Request("https://6github.com/owner/repo/blob/main/a.png"));
  });
  assert.deepEqual(seen, [
    ["raw.githubusercontent.com", "GET", true],
    ["raw.githubusercontent.com", "POST", false],
    ["raw.githubusercontent.com", "GET", false],
    ["objects.githubusercontent.com", "GET", false],
    ["avatars.githubusercontent.com", "GET", true],
    ["github.com", "GET", false],
  ]);
});

test("资源 Worker 将 ghassets 镜像来源映射回 githubassets", async () => {
  let upstream;
  await withFetch(async (request) => { upstream = request; return new Response("ok"); },
    () => assetWorker.fetch(new Request("https://raw.6githubusercontent.com/o/r/main/a", { headers: {
      Origin: "https://github-ghassets.6github.com", Referer: "https://ghassets.6github.com/assets/x.js",
    } })));
  assert.equal(upstream.headers.get("Origin"), "https://github.githubassets.com");
  assert.equal(upstream.headers.get("Referer"), "https://githubassets.com/assets/x.js");
});

function chunkedResponse(chunks, delays = [], type = "text/html; charset=utf-8") {
  const encoder = new TextEncoder();
  let index = 0;
  return new Response(new ReadableStream({
    async pull(controller) {
      if (index >= chunks.length) return controller.close();
      if (delays[index]) await new Promise((resolve) => setTimeout(resolve, delays[index]));
      controller.enqueue(typeof chunks[index] === "string" ? encoder.encode(chunks[index]) : chunks[index]);
      index += 1;
    },
  }), { headers: { "Content-Type": type } });
}

test("合并小块后仍正确改写跨块 URL、UTF-8 与图片", async () => {
  const html = '<p>中文😀</p><img src="https://avatars.githubusercontent.com/u/1"><a href="https://github.com/o/r">x</a>' +
    '<img src="/o/r/raw/main/a.png"><img src="https://example.com/a.png"><script>var u="https://github.com/keep"</script>';
  const bytes = new TextEncoder().encode(html.repeat(50));
  const pieces = [];
  for (let offset = 0; offset < bytes.length; offset += 7) pieces.push(bytes.slice(offset, offset + 7));
  const response = await withFetch(async () => chunkedResponse(pieces),
    () => mainWorker.fetch(new Request("https://6github.com/o/r")));
  const body = await response.text();
  const expected = '<p>中文😀</p><img src="https://6github.com/_proxy/image/avatars.githubusercontent.com/u/1"><a href="https://6github.com/o/r">x</a>' +
    '<img src="https://6github.com/_proxy/image/raw.githubusercontent.com/o/r/main/a.png"><img src="https://example.com/a.png"><script>var u="https://github.com/keep"</script>';
  assert.equal(body, expected.repeat(50));
});

test("上游停顿时已到达的正文立即输出，不等待合并上限", async () => {
  const response = await withFetch(async () => chunkedResponse(["first https://github.com/a ", "second"], [0, 300], "text/plain; charset=utf-8"),
    () => mainWorker.fetch(new Request("https://6github.com/o/r/file")));
  const reader = response.body.getReader();
  const started = Date.now();
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.ok(Date.now() - started < 200, "first chunk should not wait for the stalled upstream");
  assert.match(first, /^first https:\/\/6github\.com\/a/);
  let rest = "";
  for (let part; !(part = await reader.read()).done;) rest += new TextDecoder().decode(part.value);
  assert.equal(first + rest, "first https://6github.com/a second");
});

test("认证路径与帮助页规则防斜杠折叠、编码点段与 /sudo 绕过", async () => {
  let calls = 0;
  await withFetch(async () => { calls += 1; return new Response("ok"); }, async () => {
    for (const path of [
      "//session", "//settings/tokens", "/%2fsession", "/%2flogin", "/%5clogin",
      "/%5csettings", "/foo/%2e%2e/session", "/foo/%2e%2e/log%69n", "/%2e/oauth/authorize", "/sudo",
    ]) {
      const response = await mainWorker.fetch(new Request("https://6github.com" + path, { method: "POST", body: "x" }));
      assert.equal(response.status, 403, path);
    }
    for (const path of ["//", "/%2e", "/%2fcopilot", "/copil%6ft"]) {
      const response = await mainWorker.fetch(new Request("https://6github.com" + path));
      assert.equal(response.status, 302, path);
      assert.equal(response.headers.get("Location"), "https://help.6github.com/", path);
    }
    for (const path of ["//", "/%2flogin", "/copil%6ft"]) {
      const response = await assetWorker.fetch(new Request("https://raw.6githubusercontent.com" + path));
      assert.equal(response.status, 302, path);
      assert.equal(response.headers.get("Location"), "https://help.6github.com/", path);
    }
  });
  assert.equal(calls, 0);
});

test("saved_user_sessions 凭据 Cookie 在请求中被拒绝且在响应中被移除", async () => {
  let calls = 0;
  await withFetch(async () => {
    calls += 1;
    const headers = new Headers({ "Content-Type": "text/plain" });
    headers.append("Set-Cookie", "saved_user_sessions=secret; Domain=.github.com; Path=/; Secure");
    headers.append("Set-Cookie", "logged_in=no; Domain=.github.com; Path=/; Secure");
    return new Response("ok", { headers });
  }, async () => {
    assert.equal((await mainWorker.fetch(new Request("https://6github.com/owner/repo", {
      headers: { Cookie: "saved_user_sessions=secret" },
    }))).status, 403);
    assert.equal((await assetWorker.fetch(new Request("https://raw.6githubusercontent.com/o/r/main/a", {
      headers: { Cookie: "saved_user_sessions=secret" },
    }))).status, 403);
    assert.equal(calls, 0);

    const response = await mainWorker.fetch(new Request("https://6github.com/owner/repo"));
    const cookies = response.headers.getSetCookie();
    assert.equal(cookies.length, 1);
    assert.ok(cookies[0].startsWith("logged_in=no;"));
  });
});

test("Location 中的明文 http GitHub 链接升级为 https 镜像地址", async () => {
  for (const [worker, reqUrl] of [[mainWorker, "https://6github.com/old"], [assetWorker, "https://raw.6githubusercontent.com/old"]]) {
    for (const [loc, expected] of [
      ["http://github.com/owner/repo", "https://6github.com/owner/repo"],
      ["http://raw.githubusercontent.com/o/r/main/a", "https://raw.6githubusercontent.com/o/r/main/a"],
      ["http://github.githubassets.com/assets/app.js", "https://github-ghassets.6github.com/assets/app.js"],
      ["http://example.com/keep-external", "http://example.com/keep-external"],
    ]) {
      const response = await withFetch(async () => new Response(null, { status: 302, headers: { Location: loc } }),
        () => worker.fetch(new Request(reqUrl)));
      assert.equal(response.headers.get("Location"), expected);
    }
  }
});

test("CSP 补充 worker-src/media-src/frame-src/form-action 的 GitHub 镜像源且不污染其他指令", async () => {
  const csp = "default-src 'none'; worker-src github.com/assets-cdn/worker/; media-src github.com; frame-src viewscreen.githubusercontent.com; form-action 'self' github.com; frame-ancestors 'none'";
  const response = await withFetch(async () => new Response(null, { status: 204, headers: { "Content-Security-Policy": csp } }),
    () => mainWorker.fetch(new Request("https://6github.com/owner/repo")));
  const patched = response.headers.get("Content-Security-Policy");
  assert.match(patched, /worker-src github\.com\/assets-cdn\/worker\/ 6github\.com\/assets-cdn\/worker\//);
  assert.match(patched, /media-src github\.com 6github\.com/);
  assert.match(patched, /frame-src viewscreen\.githubusercontent\.com viewscreen\.6githubusercontent\.com/);
  assert.match(patched, /form-action 'self' github\.com 6github\.com/);
  assert.match(patched, /frame-ancestors 'none'/);
});

test("HTML 图片同源改写与普通文本域名缓存隔离且不破坏转义斜线和带空格 CSP meta", async () => {
  const html = '<meta http-equiv=" Content-Security-Policy " content="script-src \'none\'">' +
    '<img src="https://avatars.githubusercontent.com/u/1"><img srcset="https://camo.githubusercontent.com/a 1x, https://raw.githubusercontent.com/o/r/main/b.png 2x">' +
    '<p>escaped https:\\/\\/avatars.githubusercontent.com\\/u\\/2</p>';
  const htmlResp = await withFetch(async () => chunkedResponse([html]),
    () => mainWorker.fetch(new Request("https://6github.com/o/r")));
  const out = await htmlResp.text();
  assert.ok(out.includes('src="https://6github.com/_proxy/image/avatars.githubusercontent.com/u/1"'));
  assert.ok(out.includes('srcset="https://6github.com/_proxy/image/camo.githubusercontent.com/a 1x, https://6github.com/_proxy/image/raw.githubusercontent.com/o/r/main/b.png 2x"'));
  assert.ok(out.includes('https:\\/\\/avatars.6githubusercontent.com\\/u\\/2'));
  assert.match(out, /content="script-src 'self' https:\/\/6github\.com https:\/\/\*\.6github\.com"/);

  // 普通文本响应必须继续把 avatars 映射到 avatars.6githubusercontent.com，不受 HTML 路径污染。
  const textResp = await withFetch(async () => new Response("https://avatars.githubusercontent.com/u/1", {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  }), () => mainWorker.fetch(new Request("https://6github.com/o/r/plain")));
  assert.equal(await textResp.text(), "https://avatars.6githubusercontent.com/u/1");
});

test("日志分析识别 image-type 与 image-processing 诊断原因", () => {
  const summary = analyzeRows([
    { $metadata: { requestId: "r1" }, $workers: { scriptName: "main" },
      source: { event: "proxy_upstream_error", version: "2026-10-15.1.abcdef", host: "camo.githubusercontent.com", method: "GET", reason: "image-type", status: 200, responseStatus: 502 } },
    { $metadata: { requestId: "r2" }, $workers: { scriptName: "main" },
      source: { event: "proxy_upstream_error", version: "2026-10-15.1.abcdef", host: "avatars.githubusercontent.com", method: "GET", reason: "image-processing", status: null, responseStatus: 502 } },
  ]);
  const keys = Object.keys(summary.errors.groups);
  assert.ok(keys.some((key) => key.includes("|image-type|")));
  assert.ok(keys.some((key) => key.includes("|image-processing|")));
});

test("SVG 自闭合 script/style 不会导致 HTMLRewriter 抛错中断正文流", async () => {
  const html = '<svg><script/><style/></svg><script type="application/json">{"u":"https://github.com/a"}</script><p>https://github.com/b</p>';
  const response = await withFetch(async () => new Response(html, { headers: { "Content-Type": "text/html" } }),
    () => mainWorker.fetch(new Request("https://6github.com/o/r")));
  const out = await response.text();
  assert.equal(out, '<svg><script/><style/></svg><script type="application/json">{"u":"https://6github.com/a"}</script><p>https://6github.com/b</p>');
});

test("带 src 属性的 importmap 不会被授予代理 CSP nonce", async () => {
  const map = '{"imports":{"a":"https://github.githubassets.com/a.js"}}';
  const digest = "sha256-" + createHash("sha256").update(map).digest("base64");
  const html = `<script type="importmap" src="https://evil.example/a.js">${map}</script>`;
  const response = await withFetch(async () => new Response(html, {
    headers: { "Content-Type": "text/html", "Content-Security-Policy": `script-src '${digest}'` },
  }), () => mainWorker.fetch(new Request("https://6github.com/o/r")));
  const out = await response.text();
  assert.equal(out.includes('nonce="'), false);
  assert.equal(out, html);
});

test("主站 Worker 同样拦截 user-images 并拒绝非法主机名标签", async () => {
  let calls = 0;
  await withFetch(async () => { calls += 1; return new Response("ok"); }, async () => {
    const blocked = await mainWorker.fetch(new Request("https://user-images.6githubusercontent.com/1/a.png"));
    assert.equal(blocked.status, 302);
    assert.equal(blocked.headers.get("Location"), "https://help.6github.com/");

    for (const url of [
      "https://-ghassets.6github.com/assets/a.js",
      "https://foo..6github.com/owner/repo",
      "https://.6github.com/owner/repo",
    ]) {
      assert.equal((await mainWorker.fetch(new Request(url))).status, 403, url);
    }
    for (const url of [
      "https://a..6githubusercontent.com/o/r/main/a",
      "https://.6githubusercontent.com/o/r/main/a",
    ]) {
      assert.equal((await assetWorker.fetch(new Request(url))).status, 403, url);
    }

    // 畸形嵌入域名不触发 302 重定向到 https://.6github.com/x
    const malformedEmbed = await mainWorker.fetch(new Request("https://6github.com/https://.github.com/x"));
    assert.equal(malformedEmbed.status, 200);
    assert.equal(calls, 1);
  });
});

test("扩展凭据头/参数/Cookie 与伪造代理转发头防护，错误响应统一带版本号", async () => {
  let captured;
  await withFetch(async (request) => {
    captured = request;
    return new Response("ok");
  }, async () => {
    for (const request of [
      new Request("https://6github.com/o/r", { headers: { "X-GitHub-Token": "secret" } }),
      new Request("https://6github.com/o/r?api_key=secret"),
      new Request("https://6github.com/o/r", { headers: { Cookie: "__Secure-user_session=secret" } }),
      new Request("https://raw.6githubusercontent.com/o/r/main/a?private_token=secret"),
    ]) {
      const worker = request.url.includes("6githubusercontent") ? assetWorker : mainWorker;
      const response = await worker.fetch(request);
      assert.equal(response.status, 403, request.url);
      assert.match(response.headers.get("X-Proxy-Version"), /^2026-10-15\.1\./);
    }
    assert.equal(captured, undefined);

    const clean = await mainWorker.fetch(new Request("https://6github.com/o/r", {
      headers: {
        "X-Forwarded-Host": "evil.example",
        Forwarded: "host=evil.example",
        "X-Original-URL": "/admin",
        "X-Rewrite-URL": "/admin",
      },
    }));
    assert.equal(clean.status, 200);
    for (const name of ["X-Forwarded-Host", "Forwarded", "X-Original-URL", "X-Rewrite-URL"]) {
      assert.equal(captured.headers.has(name), false, name);
    }
  });
});

test("图片网关剥离 Refresh、旧版 CSP 与 Access-Control-Allow-Credentials", async () => {
  const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const response = await withFetch(async () => new Response(png, { headers: {
    "Content-Type": "image/png",
    Refresh: "0; url=https://evil.example",
    "X-Content-Security-Policy": "default-src *",
    "X-WebKit-CSP": "default-src *",
    "Access-Control-Allow-Credentials": "true",
  } }), () => mainWorker.fetch(new Request("https://6github.com/_proxy/image/camo.githubusercontent.com/a")));
  assert.equal(response.status, 200);
  for (const name of ["Refresh", "X-Content-Security-Policy", "X-WebKit-CSP", "Access-Control-Allow-Credentials"]) {
    assert.equal(response.headers.has(name), false, name);
  }
});

test("路径规范化防 ?/# 编码截断、控制字符与 Rails 格式后缀绕过", async () => {
  let calls = 0;
  await withFetch(async () => { calls += 1; return new Response("ok"); }, async () => {
    for (const path of [
      "/a%3f/%2e%2e/session",
      "/a%23/%2e%2e/settings",
      "/%00/session",
      "/%6cogin.json",
      "/session.json",
      "/settings.html",
      "/oauth.json",
    ]) {
      const response = await mainWorker.fetch(new Request("https://6github.com" + path, { method: "POST", body: "x" }));
      assert.equal(response.status, 403, path);
    }
    const loginJson = await mainWorker.fetch(new Request("https://6github.com/login.json"));
    assert.equal(loginJson.status, 302);
    assert.equal(loginJson.headers.get("Location"), "https://help.6github.com/");
  });
  assert.equal(calls, 0);
});

test("图片网关遇到 204/205 空响应体状态码安全返回 502 而不抛出 TypeError", async () => {
  for (const status of [204, 205]) {
    const response = await withFetch(async () => new Response(null, {
      status, headers: { "Content-Type": "image/png" },
    }), () => mainWorker.fetch(new Request("https://6github.com/_proxy/image/camo.githubusercontent.com/a")));
    assert.equal(response.status, 502, String(status));
    assert.match(response.headers.get("X-Proxy-Version"), /^2026-10-15\.1\./);
  }
});

test("空 Cookie 名称被安全忽略，预中止请求不触发回源，IPv6 主机与非法 Location 不被破坏", async () => {
  let calls = 0;
  const controller = new AbortController();
  controller.abort();
  await withFetch(async () => { calls += 1; return new Response("ok"); }, async () => {
    const aborted = await mainWorker.fetch(new Request("https://6github.com/o/r", { signal: controller.signal }));
    assert.equal(aborted.status, 502);
  });
  assert.equal(calls, 0);

  const response = await withFetch(async () => {
    const headers = new Headers({
      "Content-Type": "text/html; charset=utf-8",
      Location: "https://a..github.com/x",
    });
    headers.append("Set-Cookie", "=empty-name; Path=/");
    headers.append("Set-Cookie", "logged_in=no; Domain=.github.com; Path=/; Secure");
    return new Response('<a href="https://[::1]:8080/a">v6</a><a href="https://github.com/o/r">gh</a>', { status: 200, headers });
  }, () => mainWorker.fetch(new Request("https://6github.com/o/r")));
  const cookies = response.headers.getSetCookie();
  assert.equal(cookies.length, 1);
  assert.ok(cookies[0].startsWith("logged_in=no;"));
  assert.equal(response.headers.get("Location"), "https://a..github.com/x");
  const html = await response.text();
  assert.ok(html.includes('href="https://[::1]:8080/a"'));
  assert.ok(html.includes('href="https://6github.com/o/r"'));
});

test("本地 /robots.txt 在两类 Worker 均直接返回 200 不回源，代理 HTML 带 X-Robots-Tag", async () => {
  let calls = 0;
  await withFetch(async () => {
    calls += 1;
    return new Response("<html><p>hi</p></html>", { headers: { "Content-Type": "text/html; charset=utf-8" } });
  }, async () => {
    for (const [worker, url] of [
      [mainWorker, "https://6github.com/robots.txt"],
      [assetWorker, "https://marketplace-screenshots.6githubusercontent.com/robots.txt"],
    ]) {
      const get = await worker.fetch(new Request(url));
      assert.equal(get.status, 200);
      assert.equal(await get.text(), "User-agent: *\nDisallow: /\n");
      assert.equal(get.headers.get("X-Content-Type-Options"), "nosniff");
      const head = await worker.fetch(new Request(url, { method: "HEAD" }));
      assert.equal(head.status, 200);
      assert.equal(head.body, null);
    }
    assert.equal(calls, 0);

    const html = await mainWorker.fetch(new Request("https://6github.com/owner/repo"));
    assert.equal(html.headers.get("X-Robots-Tag"), "noindex, nofollow");
    assert.equal(calls, 1);
  });
});

test("运行时 env 绑定可热切换开关与采样率，非法值安全回退默认配置", async () => {
  let calls = 0;
  await withFetch(async () => {
    calls += 1;
    return new Response('<img src="https://avatars.githubusercontent.com/u/1">', {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }, async () => {
    // 关闭本地 robots.txt 后按正常回源处理
    const upstreamRobots = await mainWorker.fetch(new Request("https://6github.com/robots.txt"), {
      SERVE_LOCAL_ROBOTS_TXT: "false",
    });
    assert.equal(upstreamRobots.status, 200);
    assert.equal(calls, 1);

    // 关闭同源图片后回退为资源镜像域，不生成 /_proxy/image/
    const noProxyImg = await mainWorker.fetch(new Request("https://6github.com/owner/repo"), {
      ENABLE_SAME_ORIGIN_IMAGES: "false",
      SERVE_LOCAL_ROBOTS_TXT: "false",
    });
    assert.equal(noProxyImg.headers.get("X-Robots-Tag"), null);
    assert.equal(await noProxyImg.text(), '<img src="https://avatars.6githubusercontent.com/u/1">');

    // 非法环境变量值安全回退为默认行为（robots.txt 仍为本地 200，不回源）
    const fallback = await mainWorker.fetch(new Request("https://6github.com/robots.txt"), {
      SERVE_LOCAL_ROBOTS_TXT: "invalid-bool",
      UPSTREAM_HEADER_TIMEOUT_MS: "-999",
    });
    assert.equal(fallback.status, 200);
    assert.equal(await fallback.text(), "User-agent: *\nDisallow: /\n");
    assert.equal(calls, 2);
  });
});

test("Cloudflare 偶发 520/525 仅在 GET/HEAD 快速失败时重试一次并恢复，POST 不重试", async () => {
  for (const status of [520, 525]) {
    let attempts = 0;
    const ok = await withFetch(async () => {
      attempts += 1;
      return attempts === 1 ? new Response("transient", { status }) : new Response("recovered");
    }, () => mainWorker.fetch(new Request("https://6github.com/owner/repo"), { UPSTREAM_RETRY_DELAY_MS: "0" }));
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), "recovered");
    assert.equal(attempts, 2);

    let postAttempts = 0;
    const post = await withFetch(async () => {
      postAttempts += 1;
      return new Response("transient", { status });
    }, () => mainWorker.fetch(new Request("https://6github.com/owner/repo", { method: "POST", body: "x" }), { UPSTREAM_RETRY_DELAY_MS: "0" }));
    assert.equal(post.status, status);
    assert.equal(postAttempts, 1);
  }
});
