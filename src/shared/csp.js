/**
 * 主站 CSP 修补：保留原策略与默认继承关系，补充等价镜像来源。
 */
function patchCspHeaders(headers) {
  for (const name of ["Content-Security-Policy", "Content-Security-Policy-Report-Only"]) {
    const value = headers.get(name);
    if (value) headers.set(name, patchCspValue(value));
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
  const extraConnectSrc = [
    `https://${MIRROR_MAIN_DOMAIN}`,
    `https://api.${MIRROR_MAIN_DOMAIN}`,
    `https://*.${MIRROR_MAIN_DOMAIN}`,
    `https://${MIRROR_ASSET_DOMAIN}`,
    `https://*.${MIRROR_ASSET_DOMAIN}`,
    `https://${MIRROR_COLLECTOR_DOMAIN}`,
  ];

  // 逗号分隔的策略独立生效；每个策略只解析一次，重复指令以第一条为准。
  return csp.split(",").map((policy) => {
    const directives = policy.split(";").map((part) => part.trim().split(/\s+/)).filter(([name]) => name);
    const first = new Map();
    for (const directive of directives) {
      const name = directive[0].toLowerCase();
      if (!first.has(name)) first.set(name, directive);
    }
    const fallback = first.get("default-src");
    if (fallback) {
      // 仅补充源域的镜像等价项，保留 data:、nonce/hash 和第三方来源。
      const mirrors = fallback.slice(1).map(mirrorCspSource)
        .filter((source, index) => source !== fallback[index + 1]);
      appendCspSources(fallback, mirrors);
    }
    for (const [name, extra, inherit] of [
      ["script-src", extraScriptSrc, false],
      ["script-src-elem", extraScriptSrc, false],
      ["style-src", extraStyleSrc, false],
      ["style-src-elem", extraStyleSrc, false],
      ["font-src", extraStyleSrc, true],
      ["connect-src", extraConnectSrc, true],
      ["img-src", extraStyleSrc, true],
      ["media-src", [], false],
      ["worker-src", [], false],
      ["frame-src", [], false],
      ["child-src", [], false],
      ["form-action", [], false],
    ]) {
      let directive = first.get(name);
      // 有 default-src 才创建具体指令并继承其来源；否则本来就未限制该类型。
      if (!directive && inherit && fallback) {
        directive = [name, ...fallback.slice(1)];
        directives.push(directive);
      }
      if (directive) {
        appendCspSources(directive, directive.slice(1).map(mirrorCspSource)
          .filter((source, index) => source !== directive[index + 1]));
        appendCspSources(directive, extra);
      }
    }
    return directives.map((tokens) => tokens.join(" ")).join("; ");
  }).join(", ");
}

function appendCspSources(directive, extraSources) {
  if (!extraSources.length) return;
  const sources = new Set(directive.slice(1).filter((source) => source.toLowerCase() !== "'none'"));
  for (const source of extraSources) sources.add(source);
  directive.splice(1, directive.length - 1, ...sources);
}

/**
 * 资源站 CSP 镜像：保留上游沙箱（避免直接打开 SVG/HTML 时执行脚本），仅为其中的源站主机补充镜像来源。
 */
function mirrorCspHeaders(headers) {
  for (const name of ["Content-Security-Policy", "Content-Security-Policy-Report-Only", "X-Content-Security-Policy", "X-WebKit-CSP"]) {
    const value = headers.get(name);
    if (value) headers.set(name, mirrorCspValue(value));
  }
}

function mirrorCspValue(csp) {
  return csp.split(",").map((policy) => policy.split(";").map((part) => {
    const tokens = part.trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) return "";
    const sources = new Set(tokens.slice(1));
    for (const source of tokens.slice(1)) sources.add(mirrorCspSource(source));
    return [tokens[0], ...sources].join(" ");
  }).filter(Boolean).join("; ")).join(", ");
}
