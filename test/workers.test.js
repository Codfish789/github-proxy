import assert from "node:assert/strict";
import test from "node:test";

import mainWorker from "../github.com/worker.js";
import assetWorker from "../githubusercontent.com/worker.js";

async function withMockFetch(mock, callback) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = mock;
  try {
    return await callback();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

test("主 Worker 将路径中的完整 GitHub URL 重定向为镜像路径", async () => {
  const response = await mainWorker.fetch(
    new Request(
      "https://6github.com/https://github.com/Codfish789/github-proxy?tab=readme"
    )
  );

  assert.equal(response.status, 302);
  assert.equal(
    response.headers.get("Location"),
    "https://6github.com/Codfish789/github-proxy?tab=readme"
  );
});

test("完整 githubusercontent URL 重定向到对应资源镜像子域", async () => {
  const rawResponse = await mainWorker.fetch(
    new Request(
      "https://6github.com/https://raw.githubusercontent.com/Codfish789/github-proxy/main/README.md?download=1"
    )
  );
  assert.equal(rawResponse.status, 302);
  assert.equal(
    rawResponse.headers.get("Location"),
    "https://raw.6githubusercontent.com/Codfish789/github-proxy/main/README.md?download=1"
  );

  const avatarResponse = await mainWorker.fetch(
    new Request(
      "https://6github.com/https://avatars.githubusercontent.com/u/1?v=4"
    )
  );
  assert.equal(avatarResponse.status, 302);
  assert.equal(
    avatarResponse.headers.get("Location"),
    "https://avatars.6githubusercontent.com/u/1?v=4"
  );
});

test("完整 GitHub 子域 URL 重定向到对应主镜像子域", async () => {
  const response = await mainWorker.fetch(
    new Request("https://6github.com/https://api.github.com/repos/octocat/hello-world")
  );
  assert.equal(response.status, 302);
  assert.equal(
    response.headers.get("Location"),
    "https://api.6github.com/repos/octocat/hello-world"
  );
});

test("内嵌 URL 重定向不接受非 GitHub 目标或镜像子域", async () => {
  let fetchCount = 0;
  await withMockFetch(
    async () => {
      fetchCount += 1;
      return new Response("not redirected", {
        headers: { "Content-Type": "text/plain" },
      });
    },
    async () => {
      const external = await mainWorker.fetch(
        new Request("https://6github.com/https://example.com/path")
      );
      assert.equal(external.status, 200);

      const subdomain = await mainWorker.fetch(
        new Request("https://api.6github.com/https://github.com/repos")
      );
      assert.equal(subdomain.status, 200);
    }
  );

  assert.equal(fetchCount, 2);
});

test("主 Worker 正确映射子域及来源请求头", async () => {
  let upstreamRequest;

  await withMockFetch(
    async (request) => {
      upstreamRequest = request;
      return new Response("{}", {
        headers: { "Content-Type": "application/json" },
      });
    },
    async () => {
      const response = await mainWorker.fetch(
        new Request("https://api.6github.com/repos/octocat/hello-world", {
          headers: {
            Origin: "https://6github.com",
            Referer: "https://6github.com/octocat/hello-world",
          },
        })
      );
      assert.equal(response.status, 200);
    }
  );

  assert.equal(
    upstreamRequest.url,
    "https://api.github.com/repos/octocat/hello-world"
  );
  assert.equal(upstreamRequest.headers.get("Origin"), "https://github.com");
  assert.equal(
    upstreamRequest.headers.get("Referer"),
    "https://github.com/octocat/hello-world"
  );
});

test("主 Worker 重写响应域名并保留已有 Vary", async () => {
  const sourceBody = [
    "https://github.com/octocat/hello-world",
    "https://raw.githubusercontent.com/octocat/hello-world/main/README.md",
    "https://github.githubassets.com/assets/app.js",
  ].join("\n");

  const response = await withMockFetch(
    async () =>
      new Response(sourceBody, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy":
            "default-src 'none'; script-src 'self'; style-src-elem 'self'; connect-src 'self'",
          Vary: "Accept-Encoding",
          Digest: "sha-256=source-only",
          "Accept-Ranges": "bytes",
        },
      }),
    () =>
      mainWorker.fetch(
        new Request("https://6github.com/octocat/hello-world", {
          headers: { Origin: "https://api.6github.com" },
        })
      )
  );

  const body = await response.text();
  assert.match(body, /https:\/\/6github\.com\/octocat\/hello-world/);
  assert.match(body, /https:\/\/raw\.6githubusercontent\.com\//);
  assert.match(body, /https:\/\/github-ghassets\.6github\.com\//);
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "https://api.6github.com");
  assert.equal(response.headers.get("Vary"), "Accept-Encoding, Origin");
  assert.equal(response.headers.has("Digest"), false);
  assert.equal(response.headers.has("Accept-Ranges"), false);

  const cspDirectives = new Map(
    response.headers
      .get("Content-Security-Policy")
      .split(";")
      .map((directive) => directive.trim().split(/\s+/, 1)[0])
      .filter(Boolean)
      .map((name) => [name, true])
  );
  assert.equal(cspDirectives.has("style-src"), false);
  assert.equal(cspDirectives.has("style-src-elem"), true);
  assert.equal(cspDirectives.has("font-src"), true);
  assert.equal(cspDirectives.has("img-src"), true);
});

test("主 Worker 不改写分段响应的字节内容", async () => {
  const sourceBody = "https://github.com/partial";
  const response = await withMockFetch(
    async () =>
      new Response(sourceBody, {
        status: 206,
        headers: {
          "Content-Type": "text/plain",
          "Content-Range": "bytes 0-25/100",
        },
      }),
    () => mainWorker.fetch(new Request("https://6github.com/partial"))
  );

  assert.equal(response.status, 206);
  assert.equal(await response.text(), sourceBody);
});

test("主 Worker 正确重写重定向并处理无响应体状态", async () => {
  const redirect = await withMockFetch(
    async () =>
      new Response(null, {
        status: 302,
        headers: { Location: "https://github.com/octocat" },
      }),
    () => mainWorker.fetch(new Request("https://6github.com/old-path"))
  );
  assert.equal(redirect.headers.get("Location"), "https://6github.com/octocat");

  const noContent = await withMockFetch(
    async () =>
      new Response(null, {
        status: 204,
        headers: { "Content-Type": "application/json" },
      }),
    () => mainWorker.fetch(new Request("https://api.6github.com/events"))
  );
  assert.equal(noContent.status, 204);
  assert.equal(await noContent.text(), "");
});

test("CORS 预检响应声明完整的缓存区分条件", async () => {
  const response = await mainWorker.fetch(
    new Request("https://api.6github.com/repos", {
      method: "OPTIONS",
      headers: {
        Origin: "https://6github.com",
        "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "Authorization",
      },
    })
  );

  assert.equal(response.status, 204);
  assert.equal(response.headers.get("Access-Control-Allow-Methods"), "GET");
  assert.equal(
    response.headers.get("Vary"),
    "Origin, Access-Control-Request-Method, Access-Control-Request-Headers"
  );
});

test("上游异常被转换为 502", async () => {
  const mainResponse = await withMockFetch(
    async () => {
      throw new Error("network unavailable");
    },
    () => mainWorker.fetch(new Request("https://6github.com/octocat"))
  );
  assert.equal(mainResponse.status, 502);

  const assetResponse = await withMockFetch(
    async () => {
      throw new Error("network unavailable");
    },
    () =>
      assetWorker.fetch(
        new Request("https://raw.6githubusercontent.com/octocat/repo/main/file")
      )
  );
  assert.equal(assetResponse.status, 502);
});

test("资源 Worker 流式透传并正确映射来源", async () => {
  let upstreamRequest;
  const response = await withMockFetch(
    async (request) => {
      upstreamRequest = request;
      return new Response("asset-content", {
        headers: {
          "Content-Type": "text/plain",
          "Content-Security-Policy": "default-src 'none'",
        },
      });
    },
    () =>
      assetWorker.fetch(
        new Request(
          "https://raw.6githubusercontent.com/octocat/repo/main/file.txt",
          {
            headers: {
              Origin: "https://6github.com",
              Referer: "https://6github.com/octocat/repo",
            },
          }
        )
      )
  );

  assert.equal(
    upstreamRequest.url,
    "https://raw.githubusercontent.com/octocat/repo/main/file.txt"
  );
  assert.equal(upstreamRequest.headers.get("Origin"), "https://github.com");
  assert.equal(
    upstreamRequest.headers.get("Referer"),
    "https://github.com/octocat/repo"
  );
  assert.equal(response.headers.get("Content-Security-Policy"), "default-src 'none'");
  assert.equal(await response.text(), "asset-content");
});

test("资源 Worker 继续拦截 user-images 源站", async () => {
  const response = await assetWorker.fetch(
    new Request("https://user-images.6githubusercontent.com/path/to/image.png")
  );
  assert.equal(response.status, 302);
  assert.equal(response.headers.get("Location"), "https://help.6github.com/");
});
