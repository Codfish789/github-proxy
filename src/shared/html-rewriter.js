function scriptSourceLists(csp) {
  if (!csp) return [];
  return csp.split(",").map((policy) => {
    const first = new Map();
    for (const part of policy.split(";")) {
      const [name, ...sources] = part.trim().split(/\s+/);
      if (name && !first.has(name.toLowerCase())) first.set(name.toLowerCase(), sources);
    }
    return first.get("script-src-elem") ?? first.get("script-src") ?? first.get("default-src") ?? null;
  });
}

function createHtmlPolicyContext(headers) {
  const lists = ["Content-Security-Policy", "Content-Security-Policy-Report-Only"]
    .flatMap((name) => scriptSourceLists(headers.get(name)));
  return { lists, nonce: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24)))) };
}

function addImportMapNonce(csp, nonce) {
  if (!csp) return csp;
  return csp.split(",").map((policy) => {
    const parts = policy.split(";").map((part) => part.trim().split(/\s+/)).filter(([name]) => name);
    const first = new Map();
    for (const part of parts) if (!first.has(part[0].toLowerCase())) first.set(part[0].toLowerCase(), part);
    const directive = first.get("script-src-elem") ?? first.get("script-src") ?? first.get("default-src");
    // Adding a nonce to an unsafe-inline-only policy would disable its existing scripts.
    if (directive?.some((source) => /^'(?:sha(?:256|384|512)|nonce)-[a-z0-9+/_-]+={0,2}'$/i.test(source))) {
      directive.push(`'nonce-${nonce}'`);
    }
    return parts.map((part) => part.join(" ")).join("; ");
  }).join(", ");
}

async function importMapAllowed(content, attributes, context) {
  if (attributes.some(([name, value]) => name.toLowerCase() === "src" || /<\/?(?:script|style)\b/i.test(value))) return false;
  const nonce = attributes.find(([name]) => name.toLowerCase() === "nonce")?.[1];
  const normalized = content.replace(/\r\n?/g, "\n").replace(/\0/g, "\ufffd");
  const hashes = new Map();
  for (const list of context.lists) {
    if (list === null) continue;
    const tokens = list.map((token) => token.toLowerCase());
    const authenticated = list.some((token) => /^'(?:sha(?:256|384|512)|nonce)-[a-z0-9+/_-]+={0,2}'$/i.test(token));
    if (!authenticated && !tokens.includes("'strict-dynamic'") && tokens.includes("'unsafe-inline'")) continue;
    if (nonce && list.some((token) => token.match(/^'nonce-([a-z0-9+/_-]+={0,2})'$/i)?.[1] === nonce)) continue;
    let allowed = false;
    for (const token of list) {
      const match = token.match(/^'sha(256|384|512)-([a-z0-9+/_-]+={0,2})'$/i);
      if (!match) continue;
      const algorithm = `SHA-${match[1]}`;
      if (!hashes.has(algorithm)) {
        const digest = await crypto.subtle.digest(algorithm, new TextEncoder().encode(normalized));
        hashes.set(algorithm, btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/=+$/, ""));
      }
      if (hashes.get(algorithm) === match[2].replaceAll("-", "+").replaceAll("_", "/").replace(/=+$/, "")) { allowed = true; break; }
    }
    if (!allowed) return false;
  }
  return true;
}

function serializeScriptStart(attributes, nonce) {
  const escape = (value) => value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");
  const parts = attributes.filter(([name]) => !nonce || name.toLowerCase() !== "nonce");
  if (nonce) parts.push(["nonce", nonce]);
  return "<script" + parts.map(([name, value]) => ` ${name}="${escape(value)}"`).join("") + ">";
}

const RAW_IMAGE_SELECTOR = [
  'img[src*="raw" i]', 'img[srcset*="raw" i]', 'img[data-src*="raw" i]', 'img[data-srcset*="raw" i]',
  'source[srcset*="raw" i]', 'source[data-srcset*="raw" i]', 'video[poster*="raw" i]',
  'input[type="image" i][src*="raw" i]', 'input[type="image" i][data-src*="raw" i]',
  'link[as="image" i][href*="raw" i]', 'link[as="image" i][imagesrcset*="raw" i]',
].join(", ");
const RAW_IMAGE_ATTRS = {
  img: ["src", "srcset", "data-src", "data-srcset"],
  input: ["src", "data-src"],
  source: ["srcset", "data-srcset"],
  video: ["poster"],
  link: ["href", "imagesrcset"],
};
const PROTECTED_HTML_SELECTOR = 'script, style, meta[http-equiv], meta[name="octolytics-url" i], meta[name="browser-stats-url" i]';

function rewriteHtmlResponse(response, context, host, method, options = {}) {
  const disableTelemetry = options.disableUpstreamTelemetry ?? DISABLE_UPSTREAM_TELEMETRY;
  const enableGuestNav = options.enableGuestNavigation ?? ENABLE_GUEST_NAVIGATION;
  const enableSameOriginImages = options.enableSameOriginImages ?? ENABLE_SAME_ORIGIN_IMAGES;
  const MAP_LIMIT = 65536;
  let raw = null;
  let textRewrite = null;
  let guestNavDepth = 0;
  const plainAttribute = createBodyTextRewriter("text/plain");
  const jsonAttribute = createBodyTextRewriter("application/json", { sameOriginImages: enableSameOriginImages });
  const start = `<!--ghp:${context.nonce}:start-->`;
  const finish = `<!--ghp:${context.nonce}:end-->`;
  const handlers = {
    element(element) {
      const tag = element.tagName.toLowerCase();
      const html = element.namespaceURI === "http://www.w3.org/1999/xhtml";
      if (html && tag === "meta" && (element.getAttribute("http-equiv") || "").trim().toLowerCase() === "content-security-policy") {
        element.before(start, { html: true });
        element.after(finish, { html: true });
        const policy = element.getAttribute("content") || "";
        context.lists.push(...scriptSourceLists(policy));
        element.setAttribute("content", addImportMapNonce(patchCspValue(policy), context.nonce));
        return;
      }
      if (html && tag === "meta" && disableTelemetry && host === MIRROR_MAIN_DOMAIN &&
        /^(?:octolytics-url|browser-stats-url)$/i.test(element.getAttribute("name") || "")) {
        // Keep the analytics client's normal success/queue cleanup path without third-party requests.
        element.setAttribute("content", LOCAL_TELEMETRY_PATH);
        return;
      }
      for (const [name, value] of [...element.attributes]) {
        if (/^(?:nonce|integrity|style|on.*)$/i.test(name)) continue;
        HOST_TOKEN_RE.lastIndex = 0;
        const needsRewrite = HOST_TOKEN_RE.test(value);
        HOST_TOKEN_RE.lastIndex = 0;
        if (!needsRewrite) continue;
        const rewriteAttribute = /^[\s]*[\[{]/.test(value) ? jsonAttribute : plainAttribute;
        const rewritten = rewriteAttribute(value, true);
        if (rewritten !== value) element.setAttribute(name, rewritten);
      }
      if (tag !== "script" && tag !== "style") return;
      element.before(start, { html: true });
      element.after(finish, { html: true });
      const type = (element.getAttribute("type") || "").trim().toLowerCase();
      const hasSrc = element.hasAttribute("src");
      const previous = raw;
      const previousText = textRewrite;
      const state = { type: tag === "style" ? "preserve" : type, content: "", overflow: false,
        attributes: [...element.attributes], map: html && tag === "script" && !hasSrc && type === "importmap",
        guest: html && tag === "script" && !hasSrc && type === "application/json" && guestNavDepth > 0 &&
          element.getAttribute("data-target") === "react-partial.embeddedData" };
      // 外来命名空间（如 <svg><script/></svg>）的自闭合节点没有闭合标签，onEndTag 会抛错。
      // 必须在修改 raw 或调用 removeAndKeepContent 前注册 onEndTag。
      try {
        element.onEndTag(async (end) => {
          if (state.map || state.guest) {
            if (state.overflow) end.after("</script>", { html: true });
            else {
              let content = state.content;
              let nonce;
              try {
                JSON.parse(content);
                if (state.guest) {
                  content = createBodyTextRewriter("application/json", { sameOriginImages: enableSameOriginImages })(adaptGuestNavigation(content), true);
                } else if (await importMapAllowed(content, state.attributes, context)) {
                  content = createBodyTextRewriter("application/json", { sameOriginImages: enableSameOriginImages })(content, true);
                  nonce = context.nonce;
                }
              } catch (_) { /* Invalid/untrusted maps keep their original CSP behavior. */ }
              end.after(serializeScriptStart(state.attributes, nonce) + content + "</script>", { html: true });
            }
          }
          raw = previous;
          textRewrite = previousText;
        });
      } catch (_) {
        return;
      }
      raw = state;
      textRewrite = null;
      if (state.map || state.guest) element.removeAndKeepContent();
    },
    text(chunk) {
      if (raw?.map || raw?.guest) {
        if (raw.overflow) return;
        if (raw.content.length + chunk.text.length > MAP_LIMIT) {
          chunk.before(serializeScriptStart(raw.attributes) + raw.content, { html: true });
          raw.content = "";
          raw.overflow = true;
          return;
        }
        raw.content += chunk.text;
        chunk.remove();
        return;
      }
      if (raw && !/^(?:application\/json|application\/[\w.+-]+\+json)$/.test(raw.type)) return;
      textRewrite ||= createBodyTextRewriter("application/json", { sameOriginImages: enableSameOriginImages });
      const output = textRewrite(chunk.text, chunk.lastInTextNode);
      chunk.replace(output, { html: true });
      if (chunk.lastInTextNode) textRewrite = null;
    },
  };
  const rewriter = new HTMLRewriter();
  const sameOriginImages = enableSameOriginImages && host === MIRROR_MAIN_DOMAIN;
  if (sameOriginImages) {
    // camo / avatars URL 由下游单遍流式扫描直接改写；HTMLRewriter 仅注册单条合并选择器处理 raw 图片属性，
    // 兼顾每请求选择器编译耗时与流式吞吐。
    rewriter.on(RAW_IMAGE_SELECTOR, {
      element(element) {
        const attrs = RAW_IMAGE_ATTRS[element.tagName.toLowerCase()];
        if (!attrs) return;
        for (const attr of attrs) {
          const value = element.getAttribute(attr);
          if (!value) continue;
          const rewritten = attr.endsWith("srcset") ? sameOriginImageSrcset(value) : sameOriginImageUrl(value, true, true);
          if (rewritten && rewritten !== value) element.setAttribute(attr, rewritten);
        }
      },
    });
  }
  if (enableGuestNav && host === MIRROR_MAIN_DOMAIN) rewriter.on('react-partial[partial-name="global-nav-bar"]', {
    element(element) {
      if (element.namespaceURI !== "http://www.w3.org/1999/xhtml") return;
      try {
        element.onEndTag(() => { guestNavDepth -= 1; });
      } catch (_) {
        return;
      }
      guestNavDepth += 1;
    },
  });
  rewriter.on(PROTECTED_HTML_SELECTOR, handlers);
  rewriter.onDocument({
    comments(comment) {
      comment.before(start, { html: true });
      comment.after(finish, { html: true });
    },
    end(end) {
      // An unterminated script must stay unterminated, rather than becoming executable.
      if ((raw?.map || raw?.guest) && !raw.overflow) end.append(serializeScriptStart(raw.attributes) + raw.content, { html: true });
    },
  });
  // Native parsing only visits protected nodes; ordinary HTML keeps the fast stream scanner.
  const body = rewriter.transform(response).body;
  return new Response(rewriteTextStream(body, host, method, "text/html", createProtectedHtmlRewriter(start, finish, sameOriginImages)), response);
}

function createProtectedHtmlRewriter(start, finish, sameOriginImages = false) {
  const rewrite = createBodyTextRewriter("text/plain", { sameOriginImages });
  const maxKeep = Math.max(start.length, finish.length) - 1;
  let depth = 0;
  let pending = "";
  return (input, final) => {
    let text = pending ? pending + input : input;
    pending = "";
    let parts = null;
    while (true) {
      const open = text.indexOf(start);
      const close = text.indexOf(finish);
      const opening = open >= 0 && (close < 0 || open < close);
      const at = opening ? open : close;
      if (at < 0) {
        if (!final && text.length) {
          // 两个保护标记都以 '<' 开头；仅检查尾部 maxKeep 字符内存在的 '<'，避免每块循环切片数十次。
          const minPos = Math.max(0, text.length - maxKeep);
          let pos = text.lastIndexOf("<");
          while (pos >= minPos) {
            const tail = text.slice(pos);
            if (start.startsWith(tail) || finish.startsWith(tail)) {
              pending = tail;
              text = text.slice(0, pos);
              break;
            }
            pos = pos > minPos ? text.lastIndexOf("<", pos - 1) : -1;
          }
        }
        const chunk = depth ? text : rewrite(text, final);
        return parts ? (parts.push(chunk), parts.join("")) : chunk;
      }
      (parts ||= []).push(depth ? text.slice(0, at) : rewrite(text.slice(0, at), true));
      text = text.slice(at + (opening ? start.length : finish.length));
      depth = opening ? depth + 1 : Math.max(0, depth - 1);
    }
  };
}
