function isIncompleteCssMapCandidate(url, enabled = FIX_INCOMPLETE_CSS_SOURCEMAPS) {
  return enabled && isGhAssetsMirrorHost(url.hostname) &&
    /^\/assets\/[a-zA-Z0-9_.-]+\.css\.map$/.test(url.pathname);
}

async function repairIncompleteCssMap(response) {
  // 只检查小型调试映射。读取超过 64 KiB 即停止检查；原分支可无损透传，
  // 包括 gzip 编码、校验器及范围响应，不重建未修改正文的流。
  const limit = 65536;
  if (!response.headers.has("Content-Encoding") && Number(response.headers.get("Content-Length")) > limit) return null;
  const reader = response.clone().body.getReader();
  let text = "";
  let size = 0;
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) return null;
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
    const map = JSON.parse(text);
    if (!map || map.version !== 3 || typeof map.file !== "string" || !/^[\w.-]+\.css$/.test(map.file) ||
      map.sections !== undefined || (map.sourceRoot !== undefined && map.sourceRoot !== "") ||
      !Array.isArray(map.names) || map.names.length !== 0 || typeof map.mappings !== "string" ||
      !Array.isArray(map.sources) || map.sources.length === 0 ||
      !map.sources.every((source) => typeof source === "string" &&
        /^(?:app\/assets\/stylesheets\/|node_modules\/@primer\/)[\w@./-]+\.(?:css|scss)$/.test(source) &&
        !source.split("/").includes("..")) ||
      (map.sourcesContent !== undefined && (!Array.isArray(map.sourcesContent) ||
        map.sourcesContent.some((content) => content !== null)))) return null;

    // 不伪造 SCSS 内容，也不将编译后的 CSS 冒充原始源码。
    // 空映射明确表示没有可用的原始映射；DevTools 仍可检查实际加载的 CSS。
    return JSON.stringify({
      version: 3, file: map.file, sources: [], names: [], mappings: "",
      x_6github: { reason: "upstream-sources-unavailable", originalSources: map.sources },
    });
  } catch (_) {
    return null;
  } finally {
    // tee 分支取消不能等待另一个分支被消费，否则会阻塞透传响应。
    reader.cancel().catch(() => {});
  }
}
