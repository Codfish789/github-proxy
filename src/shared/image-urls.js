const IMAGE_ORIGIN_LABELS = new Set(["camo", "avatars", "avatars0", "avatars1", "avatars2", "avatars3"]);

function imageOriginHost(host, allowRaw = true) {
  const lower = host.toLowerCase();
  const normalized = lower.endsWith("." + MIRROR_ASSET_DOMAIN)
    ? lower.slice(0, -(MIRROR_ASSET_DOMAIN.length)) + ORIGIN_ASSET_DOMAIN : lower;
  const suffix = "." + ORIGIN_ASSET_DOMAIN;
  if (!normalized.endsWith(suffix)) return null;
  const label = normalized.slice(0, -suffix.length);
  return IMAGE_ORIGIN_LABELS.has(label) || allowRaw && label === "raw" ? normalized : null;
}

function sameOriginImageUrl(value, allowRaw = true, allowRepoRaw = true, enabled = ENABLE_SAME_ORIGIN_IMAGES) {
  if (!enabled) return null;
  try {
    const url = new URL(value, "https://" + ORIGIN_MAIN_DOMAIN);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port) return null;
    let host = imageOriginHost(url.hostname, allowRaw);
    let path = url.pathname;
    if (!host && allowRaw && allowRepoRaw && [ORIGIN_MAIN_DOMAIN, MIRROR_MAIN_DOMAIN].includes(url.hostname)) {
      const raw = path.match(/^\/([a-z0-9_.-]+)\/([a-z0-9_.-]+)\/raw\/(.+)$/i);
      if (raw) { host = "raw." + ORIGIN_ASSET_DOMAIN; path = `/${raw[1]}/${raw[2]}/${raw[3]}`; }
    }
    if (!host) return null;
    const whitespace = value.match(/^(\s*)[\s\S]*?(\s*)$/);
    return (whitespace?.[1] || "") + "https://" + MIRROR_MAIN_DOMAIN + IMAGE_PROXY_PATH + host + path + url.search + url.hash + (whitespace?.[2] || "");
  } catch (_) { return null; }
}

function sameOriginImageSrcset(value, enabled = ENABLE_SAME_ORIGIN_IMAGES) {
  return value.replace(/((?:^|,)\s*)(\S+)/g, (_, prefix, url) => prefix + (sameOriginImageUrl(url, true, true, enabled) || rewriteRenderedUrl(url)));
}
