// @include shared/config.js

// ================== 主站特性开关 ==================

// 是否在响应内容中把 github.com → 6github.com（保持站内跳转全部走镜像）
const REWRITE_GITHUB_LINKS_IN_BODY = true;

// 公开镜像不向 GitHub 上传访问统计。保留客户端的完成回调，避免上报失败影响交互。
// false 恢复原有上报；不影响文件、导航或下载接口。
const DISABLE_UPSTREAM_TELEMETRY = true;
const LOCAL_TELEMETRY_PATH = "/_proxy/telemetry";

// GitHub 的延迟账户菜单接口对匿名请求返回 404；访客页使用明确的公开模式数据。
const ENABLE_GUEST_NAVIGATION = true;
const LOCAL_GUEST_NAVIGATION_PATH = "/_proxy/guest-navigation";

// 图片统一从主站同源加载，避免源资源域被本机 hosts/代理重定向至回环地址。
const ENABLE_SAME_ORIGIN_IMAGES = true;

// GitHub 的部分 CSS 映射没有内嵌源码，却引用未公开的构建目录。
// 仅让这些映射回退到编译后的 CSS；不改动受 SRI 校验的 CSS/JS 字节。
const FIX_INCOMPLETE_CSS_SOURCEMAPS = true;

// 正则在 Worker 初始化时编译，复用于所有响应块。
// 先查找目标域名，再检查其边界；普通 HTML/代码无需逐词处理。
const HOST_TOKEN_RE = new RegExp(
  [ORIGIN_MAIN_DOMAIN, ORIGIN_ASSET_DOMAIN, ORIGIN_GH_ASSETS_DOMAIN].map(escapeRegExp).join("|"),
  "gi"
);
const HOST_HEAD_RE = /^[0-9A-Za-z.-]+/;
const MAIN_NORMALIZE_RE = makeMirrorNormalizationRegExp(ORIGIN_MAIN_DOMAIN, MIRROR_MAIN_DOMAIN);
const ASSET_NORMALIZE_RE = makeMirrorNormalizationRegExp(ORIGIN_ASSET_DOMAIN, MIRROR_ASSET_DOMAIN);
// 仅缓存确定性的短域名转换结果，不缓存响应或用户数据。
const HOST_REWRITE_CACHE = new Map();
const DEFAULT_RUNTIME_CONFIG = Object.freeze({
  enforceHttps: ENFORCE_HTTPS,
  serveLocalRobotsTxt: SERVE_LOCAL_ROBOTS_TXT,
  cachePublicAssets: CACHE_PUBLIC_ASSETS,
  upstreamHeaderTimeoutMs: UPSTREAM_HEADER_TIMEOUT_MS,
  upstreamRetryWindowMs: UPSTREAM_RETRY_WINDOW_MS,
  upstreamRetryDelayMs: UPSTREAM_RETRY_DELAY_MS,
  upstreamMetricsSampleRate: UPSTREAM_METRICS_SAMPLE_RATE,
  disableUpstreamTelemetry: DISABLE_UPSTREAM_TELEMETRY,
  enableGuestNavigation: ENABLE_GUEST_NAVIGATION,
  enableSameOriginImages: ENABLE_SAME_ORIGIN_IMAGES,
  fixIncompleteCssSourcemaps: FIX_INCOMPLETE_CSS_SOURCEMAPS,
  rewriteAssetLinksInBody: false,
});

// ================== 主入口 ==================

export default {
  async fetch(request, env, ctx) {
    const config = resolveRuntimeConfig(env, DEFAULT_RUNTIME_CONFIG);
    const url = new URL(request.url);
    const hostname = url.hostname;
    const requestOrigin = request.headers.get("Origin");

    // 0. Host 检测：仅允许合法的 6github / 6githubusercontent 域名
    if (!isAllowedHost(hostname)) {
      return new Response("Forbidden Host", { status: 403 });
    }

    if (config.enforceHttps && url.protocol === "http:") return httpsRedirect(url, request.method);
    if (hasCredentials(request, url)) return publicOnlyError();

    // 拦截爬虫抓取镜像并消除部分源站 /robots.txt 的 618→502 报错
    if (config.serveLocalRobotsTxt && hostname !== HELP_PAGE_HOST &&
      url.pathname === "/robots.txt" && (request.method === "GET" || request.method === "HEAD")) {
      return robotsTxtResponse(request.method);
    }

    // 本地虚拟接口（图片同源代理、访客导航、本地遥测接收）
    if (config.enableSameOriginImages && hostname === MIRROR_MAIN_DOMAIN && url.pathname.startsWith(IMAGE_PROXY_PATH)) {
      return handleImageProxy(request, url, config);
    }
    if (config.enableGuestNavigation && hostname === MIRROR_MAIN_DOMAIN &&
      url.pathname === LOCAL_GUEST_NAVIGATION_PATH && (request.method === "GET" || request.method === "HEAD")) {
      return guestNavigationResponse(url, request.method);
    }
    if (config.disableUpstreamTelemetry && hostname === MIRROR_MAIN_DOMAIN &&
      url.pathname === LOCAL_TELEMETRY_PATH && request.method === "POST") {
      // 不读取、保存或转发统计正文；不能用于替代任何源站业务接口。
      return new Response(null, { status: 204, headers: {
        "Cache-Control": "no-store", "X-Proxy-Version": PROXY_VERSION,
      } });
    }

    if (request.method === "OPTIONS") {
      const corsHeaders = buildCorsHeaders(requestOrigin, request);
      if (corsHeaders) return new Response(null, { status: 204, headers: corsHeaders });
    }

    // 1. 把路径中粘贴的完整 GitHub / GitHubusercontent URL 规范化为镜像地址
    const embeddedUrlRedirect = buildEmbeddedGithubRedirect(url);
    if (embeddedUrlRedirect) return Response.redirect(embeddedUrlRedirect, 302);

    // 2. 映射到源站域名并执行帮助页跳转与认证入口拦截
    const targetUrl = buildOriginUrl(url);
    if (shouldRedirectToHelp(url, targetUrl)) return Response.redirect(HELP_PAGE_URL, 302);
    if (isAuthenticationPath(targetUrl)) return publicOnlyError();

    // 3. 回源与响应处理（请求构造与正文处理异常统一转为 502）
    try {
      const originRequest = buildOriginRequest(request, targetUrl, url, config);
      const originResponse = await fetchUpstream(originRequest, publicCacheOptions(originRequest, targetUrl, config), config);
      return await handleResponse(originResponse, url, requestOrigin, request, targetUrl.hostname, config);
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
// @include shared/cors.js
// @include shared/response-cookies.js
// @include shared/image-urls.js

// Layer 2: 回源容错、凭据门禁与路径规范化
// @include shared/runtime.js

// Layer 3: 流式正文改写器
// @include shared/text-rewriter.js
// @include shared/url-rewriter.js
// @include shared/json-rewriter.js
// @include shared/rendered-html.js
// @include shared/literal-rewriter.js
// @include shared/html-rewriter.js

// Layer 4: 可开关特性适配器
// @include shared/guest-navigation.js
// @include shared/image-proxy.js
// @include shared/css-sourcemaps.js

// ================== 主站路由与响应编排 ==================

function isAllowedHost(hostname) {
  return mirrorHostToOriginHost(hostname) !== null;
}

function buildEmbeddedGithubRedirect(clientUrl) {
  if (clientUrl.hostname !== MIRROR_MAIN_DOMAIN) return null;

  const embeddedValue = clientUrl.pathname.slice(1);
  if (!/^https?:\/\//i.test(embeddedValue)) return null;

  let embeddedUrl;
  try {
    embeddedUrl = new URL(embeddedValue);
  } catch (_) {
    return null;
  }

  if (embeddedUrl.username || embeddedUrl.password) return HELP_PAGE_URL;

  const sourceHost = embeddedUrl.hostname.toLowerCase();
  if (!isValidHostname(sourceHost)) return null;
  let mirrorHost;

  if (sourceHost === ORIGIN_MAIN_DOMAIN || sourceHost === `www.${ORIGIN_MAIN_DOMAIN}`) {
    mirrorHost = MIRROR_MAIN_DOMAIN;
  } else if (sourceHost.endsWith(ORIGIN_MAIN_SUFFIX)) {
    mirrorHost = sourceHost.slice(0, -ORIGIN_MAIN_SUFFIX.length) + MIRROR_MAIN_SUFFIX;
  } else if (sourceHost === ORIGIN_ASSET_DOMAIN) {
    mirrorHost = MIRROR_ASSET_DOMAIN;
  } else if (sourceHost.endsWith("." + ORIGIN_ASSET_DOMAIN)) {
    mirrorHost = sourceHost.slice(0, -ORIGIN_ASSET_DOMAIN.length) + MIRROR_ASSET_DOMAIN;
  } else {
    return null;
  }

  const redirectUrl = new URL(clientUrl.toString());
  redirectUrl.protocol = ORIGIN_SCHEME;
  redirectUrl.hostname = mirrorHost;
  redirectUrl.port = "";
  redirectUrl.pathname = embeddedUrl.pathname || "/";
  return redirectUrl.toString();
}

function shouldRedirectToHelp(url, targetUrl) {
  // 帮助页若被通配符路由误交给本 Worker，跳转自身会形成无限重定向。
  if (url.hostname === HELP_PAGE_HOST) return false;
  if (targetUrl && BLOCKED_ORIGIN_HOSTS.includes(targetUrl.hostname.toLowerCase())) return true;

  const pathname = url.pathname.toLowerCase();
  const normalized = normalizePathname(url.pathname)?.toLowerCase() ?? "";
  if (pathname === "/" || normalized === "/") return true;

  for (const key of BLOCKED_PATH_KEYWORDS) {
    if (pathname.includes(key)) return true;
  }
  return normalized.includes("/copilot");
}

function buildOriginUrl(clientUrl) {
  const originUrl = new URL(clientUrl.toString());
  const originHost = mirrorHostToOriginHost(originUrl.hostname);
  if (originHost) originUrl.hostname = originHost;
  originUrl.protocol = ORIGIN_SCHEME;
  return originUrl;
}

function buildOriginRequest(clientRequest, targetUrl, clientUrl, config = DEFAULT_RUNTIME_CONFIG) {
  const targetHost = targetUrl.hostname.toLowerCase();
  const isGhAssetsHost = targetHost === ORIGIN_GH_ASSETS_DOMAIN || targetHost.endsWith("." + ORIGIN_GH_ASSETS_DOMAIN);
  const isGetOrHead = clientRequest.method === "GET" || clientRequest.method === "HEAD";
  const hasRange = clientRequest.headers.has("Range");
  const isDocument = targetHost === ORIGIN_MAIN_DOMAIN && isGetOrHead && !hasRange && (
    clientRequest.headers.get("Sec-Fetch-Dest") === "document" ||
    /(?:^|,)\s*(?:text\/html|application\/xhtml\+xml)(?:\s*[;,]|$)/i.test(clientRequest.headers.get("Accept") || "") ||
    isOverviewFilesUrl(targetUrl)
  );
  const isCssMap = isIncompleteCssMapCandidate(clientUrl, config.fixIncompleteCssSourcemaps) && isGetOrHead && !hasRange;
  return createOriginRequest(clientRequest, targetUrl, {
    stripAcceptEncoding: !isGhAssetsHost,
    stripValidators: isDocument || isCssMap,
  });
}

async function handleResponse(originResponse, clientUrl, requestOrigin, request, originHost, config = DEFAULT_RUNTIME_CONFIG) {
  // WebSocket 升级响应必须原样返回，重建 Response 会丢失 webSocket 句柄。
  if (originResponse.status === 101) return originResponse;

  const newHeaders = new Headers(originResponse.headers);
  newHeaders.set("X-Proxy-Version", PROXY_VERSION);
  // Firefox 会忽略宽松的 no-referrer-when-downgrade；跨站只传来源，本站保留完整 Referer。
  const referrerPolicy = newHeaders.get("Referrer-Policy");
  if (referrerPolicy) {
    newHeaders.set("Referrer-Policy", referrerPolicy.split(",")
      .map((policy) => policy.trim().toLowerCase() === "no-referrer-when-downgrade"
        ? "strict-origin-when-cross-origin" : policy.trim()).join(", "));
  }
  rewriteResponseCookies(newHeaders, clientUrl, originHost || buildOriginUrl(clientUrl).hostname);

  const location = newHeaders.get("Location");
  if (location) newHeaders.set("Location", rewriteLocation(location, clientUrl));

  patchCspHeaders(newHeaders);

  const corsHeaders = buildCorsHeaders(requestOrigin, request);
  // 即使本次没有 Origin，也要声明缓存区分条件，避免后续跨域请求命中无 CORS 的缓存。
  newHeaders.set("Vary", mergeVaryHeader(newHeaders.get("Vary"), "Origin"));
  if (corsHeaders) {
    for (const [key, value] of corsHeaders.entries()) {
      if (key.toLowerCase() === "vary") newHeaders.set("Vary", mergeVaryHeader(newHeaders.get("Vary"), value));
      else newHeaders.set(key, value);
    }
  }
  newHeaders.set("Cross-Origin-Resource-Policy", "cross-origin");

  const responseInit = {
    status: originResponse.status,
    statusText: originResponse.statusText,
    headers: newHeaders,
  };

  const contentType = newHeaders.get("Content-Type") || "";
  if (isIncompleteCssMapCandidate(clientUrl, config.fixIncompleteCssSourcemaps) && (request.method === "GET" || request.method === "HEAD") &&
    !request.headers.has("Range") && originResponse.status === 200 &&
    isBodyRewriteEligible(newHeaders, originResponse.status) &&
    /^(?:application\/(?:json|[\w.+-]+\+json)|text\/plain)(?:\s*;|$)/i.test(contentType)) {
    if (request.method === "HEAD") {
      stripInvalidatedBodyHeaders(newHeaders);
      newHeaders.set("Cache-Control", "no-store");
    } else if (originResponse.body) {
      const repaired = await repairIncompleteCssMap(originResponse);
      if (repaired !== null) {
        stripInvalidatedBodyHeaders(newHeaders);
        newHeaders.set("Content-Type", "application/json; charset=utf-8");
        newHeaders.set("Cache-Control", "no-store");
        newHeaders.set("X-Proxy-SourceMap", "generated-only; reason=upstream-sources-unavailable");
        discardResponseBody(originResponse);
        return new Response(repaired, responseInit);
      }
    }
  }

  const overviewFiles = isOverviewFilesUrl(clientUrl) && /\bapplication\/(?:json|[\w.+-]+\+json)\b/i.test(contentType);
  if (overviewFiles) {
    const cache = newHeaders.get("Cache-Control") || "";
    if (!/(?:^|,)\s*no-store\s*(?:,|$)/i.test(cache)) newHeaders.set("Cache-Control", cache ? cache + ", no-store" : "no-store");
  }
  const rewriteBody = !isGhAssetsMirrorHost(clientUrl.hostname) &&
    isBodyRewriteEligible(newHeaders, originResponse.status);

  // HEAD / 已声明类型的 304 不能发布改写前正文的长度和校验器。
  if (request.method === "HEAD" || isNullBodyStatus(originResponse.status)) {
    if (rewriteBody) stripInvalidatedBodyHeaders(newHeaders);
    discardResponseBody(originResponse);
    return new Response(null, responseInit);
  }
  if (!originResponse.body || !rewriteBody) {
    return new Response(originResponse.body, responseInit);
  }

  stripInvalidatedBodyHeaders(newHeaders);
  if (contentType.split(";", 1)[0].trim().toLowerCase() === "text/html") {
    if (config.serveLocalRobotsTxt) newHeaders.set("X-Robots-Tag", "noindex, nofollow");
    const cache = newHeaders.get("Cache-Control") || "";
    const directives = cache.split(",").map((part) => part.trim()).filter(Boolean);
    for (const directive of ["no-transform", "no-store"]) {
      if (!directives.some((part) => part.toLowerCase() === directive)) directives.push(directive);
    }
    newHeaders.set("Cache-Control", directives.join(", "));
    const context = createHtmlPolicyContext(originResponse.headers);
    for (const name of ["Content-Security-Policy", "Content-Security-Policy-Report-Only"]) {
      if (newHeaders.has(name)) newHeaders.set(name, addImportMapNonce(newHeaders.get(name), context.nonce));
    }
    return rewriteHtmlResponse(new Response(originResponse.body, responseInit), context, clientUrl.hostname, request.method, config);
  }
  const jsonMime = /^application\/(?:json|[\w.+-]+\+json)(?:\s*;|$)/i.test(contentType);
  return new Response(rewriteTextStream(originResponse.body, clientUrl.hostname, request.method, contentType,
    overviewFiles || jsonMime ? createJsonUrlRewriter({ renderedRoot: overviewFiles, sameOriginImages: config.enableSameOriginImages }) : undefined), responseInit);
}

function isOverviewFilesUrl(url) {
  return [ORIGIN_MAIN_DOMAIN, MIRROR_MAIN_DOMAIN].includes(url.hostname) && /^\/[^/]+\/[^/]+\/overview-files\/.+/.test(url.pathname);
}

function rewriteHostnameToken(token) {
  const cached = HOST_REWRITE_CACHE.get(token);
  if (cached !== undefined) return cached;
  const rewritten = mapHostnameToken(token);
  if (HOST_REWRITE_CACHE.size >= 256) {
    HOST_REWRITE_CACHE.delete(HOST_REWRITE_CACHE.keys().next().value);
  }
  HOST_REWRITE_CACHE.set(token, rewritten);
  return rewritten;
}

function mapHostnameToken(token) {
  // 不把 github.com.example.org 或 notgithub.com 当成 GitHub 域名。
  if (token.length > 253) return token;
  if (REWRITE_GITHUB_LINKS_IN_BODY) return originHostToMirrorHost(token);
  const host = token.replace(/\.+$/, "");
  const trailingDots = token.slice(host.length);
  const lower = host.toLowerCase();
  if (lower === ORIGIN_MAIN_DOMAIN || lower.endsWith(ORIGIN_MAIN_SUFFIX)) return token;
  return originHostToMirrorHost(host) + trailingDots;
}
