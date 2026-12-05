function mergeVaryHeader(current, addKey) {
  const parts = (current || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const known = new Set(parts.map((s) => s.toLowerCase()));
  if (known.has("*")) return "*";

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
    // 仅 HTTPS 主镜像来源可获得带凭据的 CORS。资源镜像域承载用户内容（Raw、camo、渲染文件），
    // 上游 github.com 也不向 githubusercontent 来源开放带凭据读取；这些请求保留源站自身的 CORS 头。
    if (url.protocol !== "https:" || url.port || !mirrorHostToOriginHost(url.hostname)) return false;
    return url.hostname === MIRROR_MAIN_DOMAIN || url.hostname.endsWith(MIRROR_MAIN_SUFFIX);
  } catch (_) {
    return false;
  }
}
