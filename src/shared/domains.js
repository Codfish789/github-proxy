const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
// 同源图片 authority 缓存与普通主机缓存严格隔离，避免 text/plain 与 HTML 语义互相污染。
const IMAGE_AUTHORITY_CACHE = new Map();

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function makeMirrorNormalizationRegExp(origin, mirror) {
  if (!mirror.endsWith(origin)) return null;
  const prefix = mirror.slice(0, -origin.length);
  return prefix ? new RegExp(`(^|\\.)(?:${escapeRegExp(prefix)}){2,}${escapeRegExp(origin)}$`, "i") : null;
}

function isValidHostname(hostname) {
  if (!hostname || hostname.length > 253) return false;
  const labels = hostname.split(".");
  return labels.length >= 2 && labels.every((label) => DNS_LABEL_RE.test(label));
}

function isGhAssetsMirrorHost(hostname) {
  const lower = hostname.toLowerCase();
  if (!isValidHostname(lower) || !lower.endsWith(MIRROR_MAIN_SUFFIX)) return false;
  const sub = lower.slice(0, -MIRROR_MAIN_SUFFIX.length);
  if (sub === MIRROR_GH_ASSETS_TAG) return true;
  const ghAssetsSuffix = `-${MIRROR_GH_ASSETS_TAG}`;
  if (!sub.endsWith(ghAssetsSuffix)) return false;
  const prefix = sub.slice(0, -ghAssetsSuffix.length);
  return prefix.length > 0 && prefix.split(".").every((label) => DNS_LABEL_RE.test(label));
}

function mirrorHostToOriginHost(hostname) {
  const lower = hostname.toLowerCase();
  if (!isValidHostname(lower)) return null;
  if (lower === MIRROR_MAIN_DOMAIN) return ORIGIN_MAIN_DOMAIN;
  if (lower.endsWith(MIRROR_MAIN_SUFFIX)) {
    const sub = lower.slice(0, -MIRROR_MAIN_SUFFIX.length);
    const ghAssetsSuffix = `-${MIRROR_GH_ASSETS_TAG}`;
    if (sub === MIRROR_GH_ASSETS_TAG) return ORIGIN_GH_ASSETS_DOMAIN;
    if (sub.endsWith(ghAssetsSuffix)) {
      const prefix = sub.slice(0, -ghAssetsSuffix.length);
      return prefix && prefix.split(".").every((label) => DNS_LABEL_RE.test(label))
        ? `${prefix}.${ORIGIN_GH_ASSETS_DOMAIN}` : null;
    }
    return sub + ORIGIN_MAIN_SUFFIX;
  }
  if (lower === MIRROR_ASSET_DOMAIN) return ORIGIN_ASSET_DOMAIN;
  if (lower.endsWith("." + MIRROR_ASSET_DOMAIN)) {
    return lower.slice(0, -MIRROR_ASSET_DOMAIN.length) + ORIGIN_ASSET_DOMAIN;
  }
  return null;
}

function normalizeMirrorHostname(hostname) {
  let result = MAIN_NORMALIZE_RE ? hostname.replace(MAIN_NORMALIZE_RE, `$1${MIRROR_MAIN_DOMAIN}`) : hostname;
  if (ASSET_NORMALIZE_RE) result = result.replace(ASSET_NORMALIZE_RE, `$1${MIRROR_ASSET_DOMAIN}`);
  return result;
}

function originHostToMirrorHost(hostname) {
  const host = hostname.replace(/\.+$/, "");
  const trailingDots = hostname.slice(host.length);
  if (!isValidHostname(host)) return hostname;
  const lower = host.toLowerCase();
  if (lower === ORIGIN_GH_ASSETS_DOMAIN) {
    return `${MIRROR_GH_ASSETS_TAG}${MIRROR_MAIN_SUFFIX}${trailingDots}`;
  }
  if (lower.endsWith("." + ORIGIN_GH_ASSETS_DOMAIN)) {
    const prefix = host.slice(0, -(ORIGIN_GH_ASSETS_DOMAIN.length + 1));
    if (!prefix || !prefix.split(".").every((label) => DNS_LABEL_RE.test(label))) return hostname;
    return `${prefix}-${MIRROR_GH_ASSETS_TAG}${MIRROR_MAIN_SUFFIX}${trailingDots}`;
  }
  if (lower === ORIGIN_MAIN_DOMAIN || lower.endsWith(ORIGIN_MAIN_SUFFIX)) {
    return host.slice(0, -ORIGIN_MAIN_DOMAIN.length) + MIRROR_MAIN_DOMAIN + trailingDots;
  }
  if (lower === ORIGIN_ASSET_DOMAIN || lower.endsWith("." + ORIGIN_ASSET_DOMAIN)) {
    return host.slice(0, -ORIGIN_ASSET_DOMAIN.length) + MIRROR_ASSET_DOMAIN + trailingDots;
  }
  return normalizeMirrorHostname(host) + trailingDots;
}

function rewriteAuthorityToken(value, sameOriginImages = false) {
  if (sameOriginImages) {
    const cached = IMAGE_AUTHORITY_CACHE.get(value);
    if (cached !== undefined) return cached;
  } else {
    const cached = HOST_REWRITE_CACHE.get(value);
    if (cached !== undefined) return cached;
  }
  const start = value.lastIndexOf("@") + 1;
  // IPv6 字面量主机（例如 [::1]:8080）直接原样返回，避免误切分冒号。
  if (value.charCodeAt(start) === 91) return value;
  const colon = value.indexOf(":", start);
  const end = colon < 0 ? value.length : colon;
  let rewritten;
  if (sameOriginImages && start === 0 && colon < 0) {
    const imageHost = imageOriginHost(value, false);
    if (imageHost) rewritten = MIRROR_MAIN_DOMAIN + IMAGE_PROXY_PATH + imageHost;
  }
  if (rewritten === undefined) {
    rewritten = end - start > 253
      ? value
      : value.slice(0, start) + rewriteHostnameToken(value.slice(start, end)) + value.slice(end);
  }
  if (sameOriginImages && value.length <= 253) {
    if (IMAGE_AUTHORITY_CACHE.size >= 64) {
      IMAGE_AUTHORITY_CACHE.delete(IMAGE_AUTHORITY_CACHE.keys().next().value);
    }
    IMAGE_AUTHORITY_CACHE.set(value, rewritten);
  }
  return rewritten;
}

function rewriteClientUrlHeaderToOrigin(value, originOnly = false) {
  if (!value || value === "null") return null;
  try {
    const url = new URL(value);
    const originHost = mirrorHostToOriginHost(url.hostname);
    if (!originHost) return null;
    url.hostname = originHost;
    url.protocol = ORIGIN_SCHEME;
    return originOnly ? url.origin : url.toString();
  } catch (_) {
    return null;
  }
}

function rewriteLocation(locationValue, clientUrl) {
  try {
    const locUrl = new URL(locationValue, clientUrl);
    const originalHost = locUrl.hostname;
    const mappedHost = originHostToMirrorHost(originalHost);
    if (mappedHost !== originalHost) locUrl.hostname = mappedHost;
    if ((mappedHost !== originalHost || mirrorHostToOriginHost(locUrl.hostname) !== null) && locUrl.protocol === "http:") {
      locUrl.protocol = ORIGIN_SCHEME;
    }
    return locUrl.toString();
  } catch (_) {
    // 不对非法 URL 的路径或签名查询参数做盲目替换。
    return locationValue;
  }
}

function mirrorCspSource(source) {
  if (source.startsWith("'")) return source;
  // 只转换 host-source 的域名；不改 nonce/hash、scheme-source 或 URL 路径。
  const match = source.match(/^((?:[a-z][a-z0-9+.-]*:\/\/)?)(\*\.)?([^/:]+)(.*)$/i);
  if (!match) return source;
  const [, scheme, wildcard = "", host, suffix] = match;
  if (wildcard && host.toLowerCase() === ORIGIN_GH_ASSETS_DOMAIN) {
    return `${scheme}*.${MIRROR_MAIN_DOMAIN}${suffix}`;
  }
  return scheme + wildcard + originHostToMirrorHost(host) + suffix;
}

function stripUntrustedProxyHeaders(headers) {
  for (const name of ["X-Forwarded-Host", "Forwarded", "X-Original-URL", "X-Rewrite-URL"]) {
    headers.delete(name);
  }
}
