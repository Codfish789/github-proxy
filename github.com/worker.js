// ================== 配置区（所有可变信息都在这里） ==================

// 源站（被反代的站点）
const ORIGIN_SCHEME = "https:";                    // 源站协议
const ORIGIN_MAIN_DOMAIN = "github.com";           // 源站主域名
const ORIGIN_MAIN_SUFFIX = ".github.com";          // 源站子域名后缀

// 镜像站（你自己的域名）
const MIRROR_MAIN_DOMAIN = "6github.com";          // 镜像主域名
const MIRROR_MAIN_SUFFIX = ".6github.com";         // 镜像子域名后缀

// 静态资源域名覆写（如 raw / avatars 等）
const ORIGIN_ASSET_DOMAIN = "githubusercontent.com";
const MIRROR_ASSET_DOMAIN = "6githubusercontent.com";

// GitHub 静态资产域（githubassets.com 及其子域，如 github.githubassets.com）
const ORIGIN_GH_ASSETS_DOMAIN = "githubassets.com";
const MIRROR_GH_ASSETS_TAG = "ghassets";

// 分析/统计域名（如 collector.github.com）
const ORIGIN_COLLECTOR_DOMAIN = `collector.${ORIGIN_MAIN_DOMAIN}`;   // collector.github.com
const MIRROR_COLLECTOR_DOMAIN = `collector.${MIRROR_MAIN_DOMAIN}`;   // collector.6github.com

// 是否在响应内容中把 github.com → 6github.com（保持站内跳转全部走镜像）
const REWRITE_GITHUB_LINKS_IN_BODY = true;

// 由于直接反代会导致误报钓鱼，在这些片段出现时跳 HELP
const BLOCKED_PATH_KEYWORDS = ["/login", "/signup", "/copilot"];

// HELP 页面 URL
const HELP_PAGE_URL = "https://help.6github.com/";

// =============================================================

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const hostname = url.hostname;
    const requestOrigin = request.headers.get("Origin");

    // 0. Host 检测：只允许 6github 主域 / 子域 以及 6githubusercontent 主域 / 子域
    if (!isAllowedHost(hostname)) {
      return new Response("Forbidden Host", { status: 403 });
    }

    if (request.method === "OPTIONS") {
      const corsHeaders = buildCorsHeaders(requestOrigin, request);
      if (corsHeaders) {
        return new Response(null, { status: 204, headers: corsHeaders });
      }
    }

    // 1. 把路径中粘贴的完整 GitHub / GitHubusercontent URL 规范化为镜像地址。
    // 例如 /https://github.com/user/repo → https://6github.com/user/repo
    const embeddedUrlRedirect = buildEmbeddedGithubRedirect(url);
    if (embeddedUrlRedirect) {
      return Response.redirect(embeddedUrlRedirect, 302);
    }

    // 2. 检查是否需要跳转到 HELP 页面
    if (shouldRedirectToHelp(url)) {
      return Response.redirect(HELP_PAGE_URL, 302);
    }

    // 3. 把镜像域名转换成源站域名
    const targetUrl = buildOriginUrl(url);

    // 4. 构造发往源站的请求
    const originRequest = buildOriginRequest(request, targetUrl);

    // 5. 向 GitHub 源站发起请求。源站不可用时返回稳定的 502，避免暴露运行时错误页。
    let originResponse;
    try {
      originResponse = await fetch(originRequest);
    } catch (_) {
      return new Response("Upstream request failed", { status: 502 });
    }

    // 6. 处理响应（覆写域名、处理 Location、CSP、文本替换等）
    const finalResponse = await handleResponse(
      originResponse,
      url,
      requestOrigin,
      request
    );

    return finalResponse;
  },
};

// ================== 工具函数 ==================

/**
 * Host 检测：
 *  - 允许：
 *      MIRROR_MAIN_DOMAIN         (如 6github.com)
 *      *.MIRROR_MAIN_SUFFIX       (如 api.6github.com)
 *      MIRROR_ASSET_DOMAIN        (如 6githubusercontent.com)
 *      *.MIRROR_ASSET_DOMAIN      (如 raw.6githubusercontent.com)
 */
function isAllowedHost(hostname) {
  if (hostname === MIRROR_MAIN_DOMAIN) return true;
  if (hostname.endsWith(MIRROR_MAIN_SUFFIX)) return true;

  if (hostname === MIRROR_ASSET_DOMAIN) return true;
  if (hostname.endsWith("." + MIRROR_ASSET_DOMAIN)) return true;

  return false;
}

/**
 * 将主镜像域路径中粘贴的完整 GitHub URL 转成对应的镜像地址。
 * 支持 github.com / *.github.com 以及 githubusercontent.com / *.githubusercontent.com。
 * 其他目标一律不处理，避免形成开放重定向。
 * 查询参数和 URL fragment（测试或内部调用场景）由原 URL 原样保留。
 */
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

  const sourceHost = embeddedUrl.hostname.toLowerCase();
  let mirrorHost;

  if (sourceHost === ORIGIN_MAIN_DOMAIN || sourceHost === `www.${ORIGIN_MAIN_DOMAIN}`) {
    mirrorHost = MIRROR_MAIN_DOMAIN;
  } else if (sourceHost.endsWith(ORIGIN_MAIN_SUFFIX)) {
    mirrorHost =
      sourceHost.slice(0, -ORIGIN_MAIN_SUFFIX.length) + MIRROR_MAIN_SUFFIX;
  } else if (sourceHost === ORIGIN_ASSET_DOMAIN) {
    mirrorHost = MIRROR_ASSET_DOMAIN;
  } else if (sourceHost.endsWith("." + ORIGIN_ASSET_DOMAIN)) {
    mirrorHost =
      sourceHost.slice(0, -(".".length + ORIGIN_ASSET_DOMAIN.length)) +
      "." +
      MIRROR_ASSET_DOMAIN;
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

/**
 * 判断是否命中需要跳 HELP 页的路径
 * 规则：
 *  - 当且仅当 pathname === "/" 时跳 HELP
 *  - 只要 pathname 中包含 /login /signup /copilot 任意一个，就跳 HELP
 */
function shouldRedirectToHelp(url) {
  const pathname = url.pathname.toLowerCase();

  // 当且仅当路径是根路径 "/" 时，跳转到 HELP
  if (pathname === "/") {
    return true;
  }

  // 路径中只要包含 /login /signup /copilot 任意一个就跳 HELP
  for (const key of BLOCKED_PATH_KEYWORDS) {
    if (pathname.includes(key)) {
      return true;
    }
  }

  return false;
}

/**
 * 根据当前请求 URL 构造发往源站（github.com / githubusercontent.com 等）的 URL
 */
function buildOriginUrl(clientUrl) {
  const originUrl = new URL(clientUrl.toString());
  const hostname = originUrl.hostname;

  // 镜像主域名 → 源站主域名
  if (hostname === MIRROR_MAIN_DOMAIN) {
    originUrl.hostname = ORIGIN_MAIN_DOMAIN;
  }
  // 子域镜像 → 源站子域名，例如 api.6github.com → api.github.com
  else if (hostname.endsWith(MIRROR_MAIN_SUFFIX)) {
    const sub = hostname.slice(0, -MIRROR_MAIN_SUFFIX.length);
    const ghAssetsSuffix = `-${MIRROR_GH_ASSETS_TAG}`;

    if (sub === MIRROR_GH_ASSETS_TAG) {
      originUrl.hostname = ORIGIN_GH_ASSETS_DOMAIN;
    } else if (sub.endsWith(ghAssetsSuffix)) {
      originUrl.hostname =
        sub.slice(0, -ghAssetsSuffix.length) + "." + ORIGIN_GH_ASSETS_DOMAIN;
    } else {
      originUrl.hostname = sub + ORIGIN_MAIN_SUFFIX;
    }
  }
  // 静态资源镜像域名 → 源资源域名，例如 avatars.6githubusercontent.com
  else if (hostname === MIRROR_ASSET_DOMAIN) {
    originUrl.hostname = ORIGIN_ASSET_DOMAIN;
  } else if (hostname.endsWith("." + MIRROR_ASSET_DOMAIN)) {
    // xxx.6githubusercontent.com → xxx.githubusercontent.com
    originUrl.hostname =
      hostname.slice(0, -(".".length + MIRROR_ASSET_DOMAIN.length)) +
      "." +
      ORIGIN_ASSET_DOMAIN;
  }

  originUrl.protocol = ORIGIN_SCHEME;
  return originUrl;
}

/**
 * 根据原始请求构造发往源站的 Request
 */
function buildOriginRequest(clientRequest, targetUrl) {
  const newHeaders = new Headers(clientRequest.headers);

  // Host 必须改成源站域名
  newHeaders.set("Host", targetUrl.hostname);

  // Referer / Origin 按各自原有镜像域映射回源站，不能一律改成当前目标 host。
  for (const headerName of ["Referer", "Origin"]) {
    const value = newHeaders.get(headerName);
    const rewritten = rewriteClientUrlHeaderToOrigin(
      value,
      headerName === "Origin"
    );
    if (rewritten) {
      newHeaders.set(headerName, rewritten);
    }
  }

  const targetHost = targetUrl.hostname.toLowerCase();
  const isGhAssetsHost =
    targetHost === ORIGIN_GH_ASSETS_DOMAIN ||
    targetHost.endsWith("." + ORIGIN_GH_ASSETS_DOMAIN);

  if (!isGhAssetsHost) {
    newHeaders.delete("Accept-Encoding");
  }

  const init = {
    method: clientRequest.method,
    headers: newHeaders,
    redirect: "manual", // 不自动跟随重定向，方便我们自己改 Location
  };

  // GET/HEAD 没有 body
  if (clientRequest.method !== "GET" && clientRequest.method !== "HEAD") {
    init.body = clientRequest.body;
  }

  return new Request(targetUrl.toString(), init);
}

function rewriteClientUrlHeaderToOrigin(value, originOnly = false) {
  if (!value || value === "null") return null;

  try {
    const url = new URL(value);
    if (!isAllowedHost(url.hostname)) return null;
    const originUrl = buildOriginUrl(url);
    return originOnly ? originUrl.origin : originUrl.toString();
  } catch (_) {
    return null;
  }
}

/**
 * 处理源站的响应：
 * - 重写 Location 中的域名（重定向仍然走镜像域名）
 * - Patch CSP（追加 6 域名到 script-src / connect-src / img-src）
 * - 文本内容中替换 githubusercontent.com → 6githubusercontent.com
 * - 文本内容中可选替换 github.com → 6github.com（避免 66github 的问题）
 */
async function handleResponse(originResponse, clientUrl, requestOrigin, request) {
  // WebSocket 升级响应必须原样返回，重建 Response 会丢失 webSocket 句柄。
  if (originResponse.status === 101) return originResponse;

  const newHeaders = new Headers(originResponse.headers);

  // 1. 重写重定向 Location 头
  const location = newHeaders.get("Location");
  if (location) {
    newHeaders.set("Location", rewriteLocation(location, clientUrl));
  }

  // 2. Patch CSP：让浏览器允许访问你的镜像域名（script-src / connect-src / img-src）
  patchCspHeaders(newHeaders);

  const corsHeaders = buildCorsHeaders(requestOrigin, request);
  if (corsHeaders) {
    for (const [key, value] of corsHeaders.entries()) {
      if (key.toLowerCase() === "vary") {
        newHeaders.set("Vary", mergeVaryHeader(newHeaders.get("Vary"), value));
      } else {
        newHeaders.set(key, value);
      }
    }
  }

  newHeaders.set("Cross-Origin-Resource-Policy", "cross-origin");

  // 3. 非文本内容（图片、二进制等）直接透传
  if (request.method === "HEAD" || isNullBodyStatus(originResponse.status)) {
    return new Response(null, {
      status: originResponse.status,
      statusText: originResponse.statusText,
      headers: newHeaders,
    });
  }

  const contentType = newHeaders.get("Content-Type") || "";
  const isTextLike = isTextLikeContentType(contentType);

  if (!isTextLike) {
    return new Response(originResponse.body, {
      status: originResponse.status,
      statusText: originResponse.statusText,
      headers: newHeaders,
    });
  }

  if (isGhAssetsMirrorHost(clientUrl.hostname)) {
    return new Response(originResponse.body, {
      status: originResponse.status,
      statusText: originResponse.statusText,
      headers: newHeaders,
    });
  }

  // 分段响应的字节范围基于源站原文，不能在这里改变正文长度。
  if (originResponse.status === 206 || newHeaders.has("Content-Range")) {
    return new Response(originResponse.body, {
      status: originResponse.status,
      statusText: originResponse.statusText,
      headers: newHeaders,
    });
  }

  // 4. 文本内容：读出文本，做域名替换
  let text = await originResponse.text();

  // 先替换 githubusercontent.com → 6githubusercontent.com（头像、raw 等）
  text = text.replaceAll(ORIGIN_ASSET_DOMAIN, MIRROR_ASSET_DOMAIN);

  // 再可选替换 github.com → 6github.com（注意只做一次，避免 66github）
  if (REWRITE_GITHUB_LINKS_IN_BODY) {
    text = rewriteOriginMainDomainInText(text);
  }

  text = rewriteGithubAssetsHostsInText(text);
  text = normalizeMirrorMainDomainInText(text);

  // 5. 正文变化后，长度、摘要及字节范围元数据均已失效。
  stripInvalidatedBodyHeaders(newHeaders);

  return new Response(text, {
    status: originResponse.status,
    statusText: originResponse.statusText,
    headers: newHeaders,
  });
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
  ]) {
    headers.delete(name);
  }
}

function isNullBodyStatus(status) {
  return status === 204 || status === 205 || status === 304;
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

/**
 * 重写 Location 里的域名（重定向仍然走镜像域名）
 */
function rewriteLocation(locationValue, clientUrl) {
  try {
    const locUrl = new URL(locationValue, clientUrl);

    // 对 githubassets.com 做镜像转换（例如 github.githubassets.com → github.githubassets.6github.com）
    if (
      locUrl.hostname === ORIGIN_GH_ASSETS_DOMAIN ||
      locUrl.hostname.endsWith("." + ORIGIN_GH_ASSETS_DOMAIN)
    ) {
      if (locUrl.hostname === ORIGIN_GH_ASSETS_DOMAIN) {
        locUrl.hostname = `${MIRROR_GH_ASSETS_TAG}${MIRROR_MAIN_SUFFIX}`;
      } else {
        const prefix = locUrl.hostname.slice(
          0,
          -(".".length + ORIGIN_GH_ASSETS_DOMAIN.length)
        );
        locUrl.hostname = `${prefix}-${MIRROR_GH_ASSETS_TAG}${MIRROR_MAIN_SUFFIX}`;
      }
    }

    // 对 github.com 主站域名的重定向做处理
    if (
      locUrl.hostname === ORIGIN_MAIN_DOMAIN ||
      locUrl.hostname.endsWith(ORIGIN_MAIN_SUFFIX)
    ) {
      if (locUrl.hostname === ORIGIN_MAIN_DOMAIN) {
        locUrl.hostname = MIRROR_MAIN_DOMAIN;
      } else {
        locUrl.hostname =
          locUrl.hostname.slice(0, -ORIGIN_MAIN_SUFFIX.length) +
          MIRROR_MAIN_SUFFIX;
      }
    }

    // 对 githubusercontent.com 做镜像转换
    if (
      locUrl.hostname === ORIGIN_ASSET_DOMAIN ||
      locUrl.hostname.endsWith("." + ORIGIN_ASSET_DOMAIN)
    ) {
      if (locUrl.hostname === ORIGIN_ASSET_DOMAIN) {
        locUrl.hostname = MIRROR_ASSET_DOMAIN;
      } else {
        locUrl.hostname =
          locUrl.hostname.slice(
            0,
            -(".".length + ORIGIN_ASSET_DOMAIN.length)
          ) +
          "." +
          MIRROR_ASSET_DOMAIN;
      }
    }

    locUrl.hostname = normalizeMirrorMainHostname(locUrl.hostname);
    return locUrl.toString();
  } catch (e) {
    // 如果 Location 不是合法 URL，就做一个简单字符串替换兜底
    let result = locationValue.replaceAll(
      ORIGIN_ASSET_DOMAIN,
      MIRROR_ASSET_DOMAIN
    );

    if (REWRITE_GITHUB_LINKS_IN_BODY) {
      result = rewriteOriginMainDomainInText(result);
    }

    result = rewriteGithubAssetsHostsInText(result);
    result = normalizeMirrorMainDomainInText(result);

    return result;
  }
}

function rewriteOriginMainDomainInText(text) {
  const re = new RegExp(
    `(^|[^0-9A-Za-z])${escapeRegExp(ORIGIN_MAIN_DOMAIN)}`,
    "g"
  );
  return text.replace(re, `$1${MIRROR_MAIN_DOMAIN}`);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeMirrorMainDomainInText(text) {
  if (!MIRROR_MAIN_DOMAIN.endsWith(ORIGIN_MAIN_DOMAIN)) return text;
  const mirrorPrefix = MIRROR_MAIN_DOMAIN.slice(0, -ORIGIN_MAIN_DOMAIN.length);
  if (!mirrorPrefix) return text;

  const re = new RegExp(
    `(^|[^0-9A-Za-z])(?:${escapeRegExp(mirrorPrefix)}){2,}${escapeRegExp(
      ORIGIN_MAIN_DOMAIN
    )}`,
    "g"
  );

  return text.replace(re, `$1${MIRROR_MAIN_DOMAIN}`);
}

function normalizeMirrorMainHostname(hostname) {
  if (!MIRROR_MAIN_DOMAIN.endsWith(ORIGIN_MAIN_DOMAIN)) return hostname;
  const mirrorPrefix = MIRROR_MAIN_DOMAIN.slice(0, -ORIGIN_MAIN_DOMAIN.length);
  if (!mirrorPrefix) return hostname;

  const re = new RegExp(
    `(?:${escapeRegExp(mirrorPrefix)}){2,}${escapeRegExp(ORIGIN_MAIN_DOMAIN)}$`,
    "i"
  );
  return hostname.replace(re, MIRROR_MAIN_DOMAIN);
}

function rewriteGithubAssetsHostsInText(text) {
  const rootMirror = `${MIRROR_GH_ASSETS_TAG}${MIRROR_MAIN_SUFFIX}`;
  const subRe = new RegExp(
    `\\b([0-9A-Za-z-]+)\\.${escapeRegExp(ORIGIN_GH_ASSETS_DOMAIN)}\\b`,
    "g"
  );
  text = text.replace(subRe, `$1-${MIRROR_GH_ASSETS_TAG}.${MIRROR_MAIN_DOMAIN}`);

  const rootRe = new RegExp(`\\b${escapeRegExp(ORIGIN_GH_ASSETS_DOMAIN)}\\b`, "g");
  return text.replace(rootRe, rootMirror);
}

function isGhAssetsMirrorHost(hostname) {
  const lower = hostname.toLowerCase();
  if (!lower.endsWith(MIRROR_MAIN_SUFFIX)) return false;
  const sub = lower.slice(0, -MIRROR_MAIN_SUFFIX.length);
  return sub === MIRROR_GH_ASSETS_TAG || sub.endsWith(`-${MIRROR_GH_ASSETS_TAG}`);
}

/**
 * Patch CSP 相关 Header：
 *  - script-src 追加 'self' 和 https://6github.com（让 Cloudflare 自己的脚本不被挡）
 *  - connect-src 追加 6github / api.6github / 6githubusercontent / *.6githubusercontent / collector.6github.com
 *  - img-src 追加 6github / 6githubusercontent / *.6githubusercontent（让头像等图片能正常加载）
 */
function patchCspHeaders(headers) {
  const names = ["Content-Security-Policy", "Content-Security-Policy-Report-Only"];
  for (const name of names) {
    const value = headers.get(name);
    if (!value) continue;
    headers.set(name, patchCspValue(value));
  }
}

function patchCspValue(csp) {
  const extraScriptSrc = [
    "'self'",
    `https://${MIRROR_MAIN_DOMAIN}`,
    `https://*.${MIRROR_MAIN_DOMAIN}`,
  ];

  const extraStyleSrc = [
    `https://${MIRROR_MAIN_DOMAIN}`,
    `https://*.${MIRROR_MAIN_DOMAIN}`,
    `https://${MIRROR_ASSET_DOMAIN}`,
    `https://*.${MIRROR_ASSET_DOMAIN}`,
  ];

  const extraFontSrc = [
    `https://${MIRROR_MAIN_DOMAIN}`,
    `https://*.${MIRROR_MAIN_DOMAIN}`,
    `https://${MIRROR_ASSET_DOMAIN}`,
    `https://*.${MIRROR_ASSET_DOMAIN}`,
  ];

  const extraConnectSrc = [
    `https://${MIRROR_MAIN_DOMAIN}`,
    `https://api.${MIRROR_MAIN_DOMAIN}`,
    `https://*.${MIRROR_MAIN_DOMAIN}`,
    `https://${MIRROR_ASSET_DOMAIN}`,
    `https://*.${MIRROR_ASSET_DOMAIN}`,
    `https://${MIRROR_COLLECTOR_DOMAIN}`,    // collector.6github.com，修复你看到的 connect-src 报错
  ];

  const extraImgSrc = [
    `https://${MIRROR_MAIN_DOMAIN}`,
    `https://*.${MIRROR_MAIN_DOMAIN}`,
    `https://${MIRROR_ASSET_DOMAIN}`,
    `https://*.${MIRROR_ASSET_DOMAIN}`,
  ];

  // script-src 只在存在时追加（防止创建新的 script-src 覆盖原策略）
  csp = appendToExistingDirective(csp, "script-src", extraScriptSrc);

  csp = appendToExistingDirective(csp, "style-src", extraStyleSrc);
  csp = appendToExistingDirective(csp, "style-src-elem", extraStyleSrc);
  csp = appendOrAddDirective(csp, "font-src", extraFontSrc);

  // connect-src / img-src 如果不存在，就新增一个
  csp = appendOrAddDirective(csp, "connect-src", extraConnectSrc);
  csp = appendOrAddDirective(csp, "img-src", extraImgSrc);

  return csp;
}

function mergeVaryHeader(current, addKey) {
  const parts = (current || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const known = new Set(parts.map((s) => s.toLowerCase()));

  for (const key of addKey.split(",").map((s) => s.trim()).filter(Boolean)) {
    if (!known.has(key.toLowerCase())) {
      parts.push(key);
      known.add(key.toLowerCase());
    }
  }
  return parts.join(", ");
}

function buildCorsHeaders(originValue, request) {
  if (!originValue) return null;
  if (!isAllowedCorsOrigin(originValue)) return null;

  const headers = new Headers();
  headers.set("Access-Control-Allow-Origin", originValue);
  headers.set("Access-Control-Allow-Credentials", "true");
  let vary = "Origin";

  const requestMethod = request.headers.get("Access-Control-Request-Method");
  if (requestMethod) {
    headers.set("Access-Control-Allow-Methods", requestMethod);
    vary = mergeVaryHeader(vary, "Access-Control-Request-Method");
  }

  const requestHeaders = request.headers.get("Access-Control-Request-Headers");
  if (requestHeaders) {
    headers.set("Access-Control-Allow-Headers", requestHeaders);
    vary = mergeVaryHeader(vary, "Access-Control-Request-Headers");
  }

  headers.set("Vary", vary);
  headers.set("Access-Control-Max-Age", "86400");

  return headers;
}

function isAllowedCorsOrigin(originValue) {
  try {
    const url = new URL(originValue);
    if (url.protocol !== "https:" && url.protocol !== "http:") return false;
    return isAllowedHost(url.hostname);
  } catch (_) {
    return false;
  }
}
/**
 * 只在 directive 存在时追加（用于 script-src，避免创建新的 script-src）
 */
function appendToExistingDirective(csp, directiveName, extraSources) {
  return updateCspDirective(csp, directiveName, extraSources, false);
}

/**
 * directive 存在就追加，不存在就新增（用于 connect-src / img-src）
 */
function appendOrAddDirective(csp, directiveName, extraSources) {
  return updateCspDirective(csp, directiveName, extraSources, true);
}

function updateCspDirective(csp, directiveName, extraSources, createIfMissing) {
  const directives = csp
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
  const wanted = directiveName.toLowerCase();
  const index = directives.findIndex((directive) => {
    const [name] = directive.split(/\s+/, 1);
    return name.toLowerCase() === wanted;
  });

  if (index === -1) {
    if (createIfMissing) {
      directives.push(`${directiveName} ${extraSources.join(" ")}`);
    }
    return directives.join("; ");
  }

  const tokens = directives[index].split(/\s+/);
  const sources = tokens.slice(1);
  const known = new Set(sources);
  for (const source of extraSources) {
    if (!known.has(source)) {
      sources.push(source);
      known.add(source);
    }
  }
  directives[index] = `${tokens[0]} ${sources.join(" ")}`;
  return directives.join("; ");
}
