// @include shared/config.js

// ================== 资源站特性开关 ==================

// 是否在“文本响应 body”里把 githubusercontent.com → 6githubusercontent.com
// 为了极致加速，默认 false，仅做纯反代、重定向改写与 CSP 镜像
const REWRITE_ASSET_LINKS_IN_BODY = false;
// 资源 Worker 保持透传语义；同源图片入口由主站 Worker 提供。
const ENABLE_SAME_ORIGIN_IMAGES = false;

const HOST_TOKEN_RE = new RegExp(escapeRegExp(ORIGIN_ASSET_DOMAIN), "gi");
const HOST_HEAD_RE = /^[0-9A-Za-z.-]+/;
const MAIN_NORMALIZE_RE = makeMirrorNormalizationRegExp(ORIGIN_MAIN_DOMAIN, MIRROR_MAIN_DOMAIN);
const ASSET_NORMALIZE_RE = makeMirrorNormalizationRegExp(ORIGIN_ASSET_DOMAIN, MIRROR_ASSET_DOMAIN);
const HOST_REWRITE_CACHE = new Map();
const DEFAULT_RUNTIME_CONFIG = Object.freeze({
  enforceHttps: ENFORCE_HTTPS,
  serveLocalRobotsTxt: SERVE_LOCAL_ROBOTS_TXT,
  cachePublicAssets: CACHE_PUBLIC_ASSETS,
  upstreamHeaderTimeoutMs: UPSTREAM_HEADER_TIMEOUT_MS,
  upstreamRetryWindowMs: UPSTREAM_RETRY_WINDOW_MS,
  upstreamRetryDelayMs: UPSTREAM_RETRY_DELAY_MS,
  upstreamMetricsSampleRate: UPSTREAM_METRICS_SAMPLE_RATE,
  disableUpstreamTelemetry: false,
  enableGuestNavigation: false,
  enableSameOriginImages: ENABLE_SAME_ORIGIN_IMAGES,
  fixIncompleteCssSourcemaps: false,
  rewriteAssetLinksInBody: REWRITE_ASSET_LINKS_IN_BODY,
});

// ================== 主入口 ==================

export default {
  async fetch(request, env, ctx) {
    const config = resolveRuntimeConfig(env, DEFAULT_RUNTIME_CONFIG);
    const clientUrl = new URL(request.url);
    const hostname = clientUrl.hostname;

    // 0. Host 检测：仅允许合法的 MIRROR_ASSET_DOMAIN 及其子域名
    if (!isAllowedHost(hostname)) {
      return new Response("Forbidden Host", { status: 403 });
    }

    if (config.enforceHttps && clientUrl.protocol === "http:") return httpsRedirect(clientUrl, request.method);
    if (hasCredentials(request, clientUrl)) return publicOnlyError();

    // 拦截爬虫抓取并消除 marketplace-screenshots 等源站 /robots.txt 返回 618→502 的线上报错
    if (config.serveLocalRobotsTxt && hostname !== HELP_PAGE_HOST &&
      clientUrl.pathname === "/robots.txt" && (request.method === "GET" || request.method === "HEAD")) {
      return robotsTxtResponse(request.method);
    }

    // 1. 计算源站 URL，执行认证路径与帮助页拦截
    const targetUrl = buildOriginUrl(clientUrl);
    if (isAuthenticationPath(targetUrl)) return publicOnlyError();
    if (shouldRedirectToHelp(clientUrl, targetUrl)) return Response.redirect(HELP_PAGE_URL, 302);

    // 2. 回源与流式透传/可选改写
    try {
      const originRequest = createOriginRequest(request, targetUrl, { stripAcceptEncoding: config.rewriteAssetLinksInBody });
      const originResponse = await fetchUpstream(originRequest, publicCacheOptions(originRequest, targetUrl, config), config);
      return await handleResponse(originResponse, clientUrl, request, targetUrl.hostname, config);
    } catch (_) {
      logUpstreamFailure(targetUrl.hostname, request.method, "response-processing");
      return gatewayError(502, "Upstream request failed");
    }
  },
};

// ================== 共享模块（分层解耦） ==================

// Layer 1: 纯域名与 HTTP 头策略
// @include shared/domains.js
// @include shared/csp.js
// @include shared/response-cookies.js
// @include shared/image-urls.js

// Layer 2: 回源容错、凭据门禁与路径规范化
// @include shared/runtime.js

// Layer 3: 可选流式正文改写器（默认关闭，仅 REWRITE_ASSET_LINKS_IN_BODY=true 时启用）
// @include shared/text-rewriter.js
// @include shared/url-rewriter.js
// @include shared/json-rewriter.js
// @include shared/rendered-html.js
// @include shared/literal-rewriter.js

// ================== 资源站路由与响应编排 ==================

function isAllowedHost(hostname) {
  const lower = hostname.toLowerCase();
  if (!isValidHostname(lower)) return false;
  return lower === MIRROR_ASSET_DOMAIN || lower.endsWith("." + MIRROR_ASSET_DOMAIN);
}

function buildOriginUrl(clientUrl) {
  const originUrl = new URL(clientUrl.toString());
  const originHost = mirrorHostToOriginHost(originUrl.hostname);
  if (originHost) originUrl.hostname = originHost;
  originUrl.protocol = ORIGIN_SCHEME;
  return originUrl;
}

function shouldRedirectToHelp(clientUrl, targetUrl) {
  if (clientUrl.hostname === HELP_PAGE_HOST) return false;
  if (BLOCKED_ORIGIN_HOSTS.includes(targetUrl.hostname.toLowerCase())) return true;

  const pathname = clientUrl.pathname.toLowerCase();
  const normalized = normalizePathname(clientUrl.pathname)?.toLowerCase() ?? "";
  if (pathname === "/" || normalized === "/") return true;

  for (const key of BLOCKED_PATH_KEYWORDS) {
    if (pathname.includes(key) || normalized.includes(key)) return true;
  }
  return false;
}

async function handleResponse(originResponse, clientUrl, request, originHost, config = DEFAULT_RUNTIME_CONFIG) {
  // WebSocket 升级响应必须原样返回，避免丢失运行时附带的 webSocket 句柄。
  if (originResponse.status === 101) return originResponse;

  const newHeaders = new Headers(originResponse.headers);
  newHeaders.set("X-Proxy-Version", PROXY_VERSION);
  rewriteResponseCookies(newHeaders, clientUrl, originHost || buildOriginUrl(clientUrl).hostname);

  const location = newHeaders.get("Location");
  if (location) newHeaders.set("Location", rewriteLocation(location, clientUrl));

  // 保留上游 CSP 并补充镜像来源；直接打开的 SVG/HTML 仍受源站沙箱保护。
  mirrorCspHeaders(newHeaders);

  const contentType = newHeaders.get("Content-Type") || "";
  const rewriteBody = config.rewriteAssetLinksInBody && isBodyRewriteEligible(newHeaders, originResponse.status);

  if (request.method === "HEAD" || isNullBodyStatus(originResponse.status)) {
    if (rewriteBody) stripInvalidatedBodyHeaders(newHeaders);
    discardResponseBody(originResponse);
    return new Response(null, {
      status: originResponse.status,
      statusText: originResponse.statusText,
      headers: newHeaders,
    });
  }

  // 默认不改正文，直接流式透传（保持 gzip/br 压缩与校验器）
  if (!rewriteBody || !originResponse.body) {
    return new Response(originResponse.body, {
      status: originResponse.status,
      statusText: originResponse.statusText,
      headers: newHeaders,
    });
  }

  stripInvalidatedBodyHeaders(newHeaders);
  return new Response(rewriteTextStream(originResponse.body, clientUrl.hostname, request.method, contentType), {
    status: originResponse.status,
    statusText: originResponse.statusText,
    headers: newHeaders,
  });
}

function rewriteHostnameToken(token) {
  const cached = HOST_REWRITE_CACHE.get(token);
  if (cached !== undefined) return cached;
  const host = token.replace(/\.+$/, "");
  const lower = host.toLowerCase();
  const rewritten = lower === ORIGIN_ASSET_DOMAIN || lower.endsWith("." + ORIGIN_ASSET_DOMAIN)
    ? host.slice(0, -ORIGIN_ASSET_DOMAIN.length) + MIRROR_ASSET_DOMAIN + token.slice(host.length)
    : token;
  if (HOST_REWRITE_CACHE.size >= 256) HOST_REWRITE_CACHE.delete(HOST_REWRITE_CACHE.keys().next().value);
  HOST_REWRITE_CACHE.set(token, rewritten);
  return rewritten;
}
