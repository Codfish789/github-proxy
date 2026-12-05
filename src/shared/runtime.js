function httpsRedirect(url, method) {
  const target = new URL(url.toString());
  target.protocol = "https:";
  target.port = "";
  // 308 保留非 GET 请求的方法和正文；GET/HEAD 使用兼容性最好的 301。
  return new Response(null, { status: method === "GET" || method === "HEAD" ? 301 : 308, headers: {
    Location: target.toString(), "Cache-Control": "no-store", "X-Proxy-Version": PROXY_VERSION,
  } });
}

function robotsTxtResponse(method) {
  const body = method === "HEAD" ? null : "User-agent: *\nDisallow: /\n";
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=86400",
      "X-Content-Type-Options": "nosniff",
      "X-Proxy-Version": PROXY_VERSION,
    },
  });
}

function createOriginRequest(clientRequest, targetUrl, { stripAcceptEncoding = false, stripValidators = false } = {}) {
  const newHeaders = new Headers(clientRequest.headers);
  stripUntrustedProxyHeaders(newHeaders);
  newHeaders.set("Host", targetUrl.hostname);

  // Referer / Origin 按各自原有镜像域映射回源站，不能一律改成当前目标 host。
  for (const headerName of ["Referer", "Origin"]) {
    const rewritten = rewriteClientUrlHeaderToOrigin(newHeaders.get(headerName), headerName === "Origin");
    if (rewritten) newHeaders.set(headerName, rewritten);
  }

  if (stripAcceptEncoding) newHeaders.delete("Accept-Encoding");
  if (stripValidators) {
    newHeaders.delete("If-None-Match");
    newHeaders.delete("If-Modified-Since");
  }

  const init = {
    method: clientRequest.method,
    headers: newHeaders,
    redirect: "manual",
    signal: clientRequest.signal,
  };
  if (clientRequest.method !== "GET" && clientRequest.method !== "HEAD") {
    init.body = clientRequest.body;
    if (init.body) init.duplex = "half";
  }
  return new Request(targetUrl.toString(), init);
}

async function fetchUpstream(request, cf, config) {
  const headerTimeoutMs = config?.upstreamHeaderTimeoutMs ?? UPSTREAM_HEADER_TIMEOUT_MS;
  const retryWindowMs = config?.upstreamRetryWindowMs ?? UPSTREAM_RETRY_WINDOW_MS;
  const retryDelayMs = config?.upstreamRetryDelayMs ?? UPSTREAM_RETRY_DELAY_MS;
  const sampleRate = config?.upstreamMetricsSampleRate ?? UPSTREAM_METRICS_SAMPLE_RATE;
  const url = new URL(request.url);
  const host = url.hostname;
  const started = Date.now();
  const sampled = Math.random() < sampleRate;
  const finish = (response, attempts, upstream, reason) => {
    if ((reason && reason !== "cancelled") || response.status >= 500) {
      logUpstreamFailure(host, request.method, reason || "http", upstream?.status ?? null, {
        responseStatus: response.status, attempts, elapsedMs: Date.now() - started,
        ...upstreamDiagnostics(upstream),
      });
    }
    if (sampled) logUpstreamMetrics(host, request.method, started, attempts, response, upstream, reason);
    return response;
  };
  if (request.signal.aborted) {
    return finish(gatewayError(502, "Upstream request cancelled"), 0, null, "cancelled");
  }
  const canRetry =
    (request.method === "GET" || request.method === "HEAD") &&
    !request.headers.has("Upgrade");

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (request.signal.aborted) abort();
    else request.signal.addEventListener("abort", abort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, headerTimeoutMs);

    let response;
    let failure;
    try {
      response = await fetch(request, cf ? { signal: controller.signal, cf } : { signal: controller.signal });
    } catch (_) {
      failure = timedOut ? "timeout" : "network";
    } finally {
      clearTimeout(timer);
      request.signal.removeEventListener("abort", abort);
    }

    if (request.signal.aborted) {
      discardResponseBody(response);
      return finish(gatewayError(502, "Upstream request cancelled"), attempt + 1, response, "cancelled");
    }

    // 101 携带 Workers 的 WebSocket 句柄，不能重建。
    if (response?.status === 101) return finish(response, attempt + 1, response);

    if (response && (!Number.isInteger(response.status) || response.status < 200 || response.status > 599)) {
      if (response.status === 618 && isExpiredReleaseLink(url)) {
        discardResponseBody(response);
        return finish(gatewayError(410,
          "Release download link has expired.\n下载链接已过期，请返回原 Release 页面重新点击下载。\n" +
          "建议保存稳定入口：https://" + MIRROR_MAIN_DOMAIN + "/<owner>/<repo>/releases/download/<tag>/<filename>\n"),
        attempt + 1, response, "expired-release-link");
      }
      discardResponseBody(response);
      return finish(gatewayError(502, "Invalid upstream response"), attempt + 1, response, "invalid-status");
    }

    // 520/525 为 Cloudflare 回源偶发连接重置/TLS 握手失败，仅对 GET/HEAD 在快速窗口内重试一次。
    const retryableStatus = response && [502, 503, 504, 520, 525].includes(response.status);
    const retryBlocked = response && (
      response.headers.has("Retry-After") ||
      response.headers.get("X-RateLimit-Remaining") === "0" ||
      response.headers.has("cf-mitigated")
    );
    if (
      attempt === 0 &&
      canRetry &&
      !timedOut &&
      (failure || retryableStatus) &&
      !retryBlocked &&
      Date.now() - started + retryDelayMs < retryWindowMs
    ) {
      // 取消失败响应的正文，释放回源连接；绝不重放 POST 等有副作用的请求。
      discardResponseBody(response);
      await sleepWithSignal(retryDelayMs, request.signal);
      if (!request.signal.aborted) continue;
      return finish(gatewayError(502, "Upstream request cancelled"), attempt + 1, response, "cancelled");
    }

    if (response) {
      return finish(response, attempt + 1, response);
    }
    return finish(gatewayError(timedOut ? 504 : 502,
      timedOut ? "Upstream request timed out" : "Upstream request failed"), attempt + 1, null, failure);
  }
}

function isExpiredReleaseLink(url) {
  // 只解释被上游拒绝的已知 Release 签名格式，不修改签名，也不猜测仓库入口。
  if (url.hostname !== "release-assets." + ORIGIN_ASSET_DOMAIN ||
    !url.pathname.startsWith("/github-production-release-asset/")) return false;
  for (const name of ["se", "sig", "sv", "sp", "sr"]) {
    if (url.searchParams.getAll(name).length !== 1 || !url.searchParams.get(name)) return false;
  }
  let expires = url.searchParams.get("se");
  try {
    // 兼容日志中出现的二次编码；只用于诊断，不写回 URL。
    if (expires.includes("%")) expires = decodeURIComponent(expires);
  } catch (_) {
    return false;
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(expires)) return false;
  const timestamp = Date.parse(expires);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === expires.slice(0, -1) + ".000Z" &&
    timestamp < Date.now();
}

function logUpstreamMetrics(host, method, started, attempts, response, upstream, reason) {
  const headers = upstream?.headers;
  const cache = headers?.get("CF-Cache-Status")?.toUpperCase();
  const age = headers?.get("Age");
  const mime = (headers?.get("Content-Type") || "").split(";", 1)[0].trim().toLowerCase();
  console.info(JSON.stringify({
    event: "proxy_upstream_metrics", version: PROXY_VERSION, host, method, status: response.status,
    upstreamStatus: upstream?.status ?? null, attempts,
    elapsedMs: Date.now() - started,
    recovered: attempts > 1 && response.status >= 200 && response.status < 400,
    cacheStatus: /^(HIT|MISS|EXPIRED|STALE|BYPASS|REVALIDATED|UPDATING|DYNAMIC|NONE|UNKNOWN)$/.test(cache || "") ? cache : null,
    ageSeconds: age && /^\d{1,10}$/.test(age) ? Number(age) : null,
    contentType: mime.length <= 100 && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mime) ? mime : null,
    reason,
  }));
}

function sleepWithSignal(ms, signal) {
  if (!ms || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); signal.removeEventListener("abort", done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

function isNullBodyStatus(status) {
  return status === 204 || status === 205 || status === 304;
}

function discardResponseBody(response) {
  // 不等待 cancel：某些上游的取消确认可能迟迟不返回。
  if (response?.body) response.body.cancel().catch(() => {});
}

function gatewayError(status, message) {
  return new Response(message, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Proxy-Version": PROXY_VERSION,
    },
  });
}

function logUpstreamFailure(host, method, reason, status, details = {}) {
  // 不记录 URL、查询参数或请求头，避免泄露 Release 签名及用户凭据。
  console.warn(JSON.stringify({ event: "proxy_upstream_error", version: PROXY_VERSION, host, method, reason, status, ...details }));
}

function upstreamDiagnostics(response) {
  const headers = response?.headers;
  const cache = headers?.get("CF-Cache-Status")?.toUpperCase();
  const mime = (headers?.get("Content-Type") || "").split(";", 1)[0].trim().toLowerCase();
  return {
    cacheStatus: /^(HIT|MISS|EXPIRED|STALE|BYPASS|REVALIDATED|UPDATING|DYNAMIC|NONE|UNKNOWN)$/.test(cache || "") ? cache : null,
    contentType: mime.length <= 100 && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mime) ? mime : null,
    retryAfterPresent: headers?.has("Retry-After") || false,
    rateLimitExhausted: headers?.get("X-RateLimit-Remaining") === "0",
    challenge: headers?.get("cf-mitigated") === "challenge",
  };
}

function publicOnlyError() {
  return gatewayError(403, "Public content only. Do not submit credentials or use authentication endpoints.");
}

// 公开图片和 Raw 文件按源站 Cache-Control 进入 Cloudflare 边缘缓存（默认仅缓存 js/css 等扩展名）。
// 凭据请求在此之前已被拒绝，缓存内容只可能是匿名公开内容；Range 由边缘缓存处理。
function publicCacheOptions(request, url, config) {
  const enabled = config?.cachePublicAssets ?? CACHE_PUBLIC_ASSETS;
  if (!enabled || request.method !== "GET" || request.headers.has("Cookie")) return undefined;
  const host = url.hostname.toLowerCase();
  const suffix = "." + ORIGIN_ASSET_DOMAIN;
  if (!host.endsWith(suffix)) return undefined;
  return PUBLIC_CACHE_LABELS.includes(host.slice(0, -suffix.length)) ? { cacheEverything: true } : undefined;
}

function hasCredentials(request, url) {
  if (url.username || url.password) return true;
  for (const name of [
    "Authorization", "Proxy-Authorization", "X-GitHub-OTP", "X-GitHub-Token",
    "X-Auth-Token", "X-Access-Token", "X-OAuth-Token", "X-Session-Token", "Private-Token", "X-API-Key",
  ]) {
    if (request.headers.has(name)) return true;
  }
  for (const name of url.searchParams.keys()) {
    if (/^(?:access_token|auth_token|oauth_token|token|client_secret|password|api_key|private_token|session_token)$/i.test(name)) return true;
  }
  // _gh_sess 是匿名页面也会使用的临时状态，不将其当作登录凭据。
  const cookies = request.headers.get("Cookie") || "";
  for (const cookie of cookies.split(";")) {
    const separator = cookie.indexOf("=");
    const name = cookie.slice(0, separator < 0 ? cookie.length : separator).trim();
    const value = separator < 0 ? "" : cookie.slice(separator + 1).trim();
    if (isCredentialCookie(name, value)) return true;
  }
  return false;
}

function isCredentialCookie(name, value) {
  return /^(?:(?:__Host-|__Secure-)?(?:gist_|private_mode_)?user_session(?:_same_site)?|saved_user_sessions|app_manifest_token|dotcom_user)$/i.test(name) ||
    name.toLowerCase() === "logged_in" && value.toLowerCase() !== "no";
}

function normalizePathname(pathname) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch (_) { return null; }
  // 拒绝控制字符，并按路径段解析反斜杠、重复斜杠与 . / ..，
  // 避免借编码后的 ? 或 # 在 URL 解析阶段截断后续路径段。
  if (/[\x00-\x1f\x7f]/.test(decoded)) return null;
  const segments = [];
  for (const part of decoded.replaceAll("\\", "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") segments.pop();
    else segments.push(part);
  }
  return "/" + segments.join("/");
}

function isAuthenticationPath(url) {
  if (url.hostname !== ORIGIN_MAIN_DOMAIN && !url.hostname.endsWith("." + ORIGIN_MAIN_DOMAIN)) return false;
  const path = normalizePathname(url.pathname);
  if (path === null) return true;
  // GitHub 顶层用户名不允许含 '.'，同步拦截 /login.json、/session.json 等 Rails 格式后缀。
  return /^\/(?:sessions?|join|password(?:_reset)?|reset_password|two-factor|oauth|applications|settings|account|logout|sudo|login|signup)(?:[\/.]|$)/i.test(path);
}

function isUtf8ContentType(contentType) {
  // 不转码未知编码；透传正文及其原始字符集、压缩和校验器。
  const charsets = [...contentType.matchAll(/;\s*charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;\s]*))/gi)];
  return charsets.every((match) => /^(utf-?8|us-ascii|ascii)$/i.test(match[1] ?? match[2] ?? match[3]));
}

function isBodyRewriteEligible(headers, status) {
  const contentType = headers.get("Content-Type") || "";
  return ![204, 205, 206].includes(status) && !headers.has("Content-Range") &&
    (headers.get("Content-Disposition") || "").split(";", 1)[0].trim().toLowerCase() !== "attachment" &&
    isTextLikeContentType(contentType) && isUtf8ContentType(contentType) &&
    contentType.split(";", 1)[0].trim().toLowerCase() !== "text/event-stream";
}

function stripInvalidatedBodyHeaders(headers) {
  for (const name of [
    "Content-Encoding",
    "Content-Length",
    "Content-MD5",
    "Content-Digest",
    "Repr-Digest",
    "Digest",
    "Accept-Ranges",
    "ETag",
    "Last-Modified",
  ]) {
    headers.delete(name);
  }
}

function isTextLikeContentType(contentType) {
  const mime = contentType.split(";", 1)[0].trim().toLowerCase();
  return (
    mime.startsWith("text/") ||
    mime === "application/javascript" ||
    mime === "application/x-javascript" ||
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/xhtml+xml" ||
    mime === "image/svg+xml" ||
    mime.endsWith("+json") ||
    mime.endsWith("+xml")
  );
}
