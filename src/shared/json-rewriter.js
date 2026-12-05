function createJsonUrlRewriter({ renderedRoot = false, sameOriginImages = ENABLE_SAME_ORIGIN_IMAGES } = {}) {
  const events = /["{}\[\]:,]/g;
  const stringEvents = /["\\]/g;
  const contentKeys = new Set(["content", "text", "html", "raw", "rawText", "rawLines", "source", "fileContents", "blobContents"]);
  let stack = [];
  let inString = false;
  let escaped = false;
  let key = false;
  let keyText = "";
  let keyOverflow = false;
  let phase = "copy";
  let buffer = "";
  let passthrough = false;
  let urlPrefix = "";
  const MARKUP_LIMIT = 524288;

  function reset() {
    stack = []; inString = false; escaped = false; key = false; keyText = "";
    keyOverflow = false; phase = "copy"; buffer = ""; passthrough = false; urlPrefix = "";
  }

  function emitString(text, output) {
    if (phase !== "markup") { output.push(text); return; }
    if (buffer.length + text.length > MARKUP_LIMIT) {
      output.push(buffer, text); buffer = ""; phase = "copy";
    } else buffer += text;
  }

  function finishMarkup() {
    try {
      const html = JSON.parse('"' + buffer + '"');
      const rewritten = rewriteRenderedHtmlUrls(html, sameOriginImages);
      return rewritten === html ? buffer : JSON.stringify(rewritten).slice(1, -1).replaceAll("<", "\\u003c");
    } catch (_) { return buffer; }
  }

  function rewriteAuthority(value) {
    try {
      const decoded = JSON.parse('"' + value + '"');
      const start = decoded.lastIndexOf("@") + 1;
      const colon = decoded.indexOf(":", start);
      const end = colon < 0 ? decoded.length : colon;
      const host = decoded.slice(start, end);
      const imageHost = sameOriginImages && start === 0 && colon < 0 && /^(?:https:\/\/|\/\/)$/i.test(urlPrefix)
        ? imageOriginHost(host, false) : null;
      if (imageHost) return JSON.stringify(MIRROR_MAIN_DOMAIN + IMAGE_PROXY_PATH + imageHost).slice(1, -1);
      const mapped = host.length <= 253 ? rewriteHostnameToken(host) : host;
      return mapped === host ? value : JSON.stringify(decoded.slice(0, start) + mapped + decoded.slice(end)).slice(1, -1);
    } catch (_) { return value; }
  }

  function rememberKey(text) {
    if (!key || keyOverflow) return;
    if (keyText.length + text.length > 256) { keyText = ""; keyOverflow = true; }
    else keyText += text;
  }

  return (text, final) => {
    if (passthrough) { if (final) reset(); return text; }
    const output = [];
    let offset = 0;
    while (offset < text.length) {
      if (!inString) {
        events.lastIndex = offset;
        const match = events.exec(text);
        if (!match) { output.push(text.slice(offset)); break; }
        output.push(text.slice(offset, match.index), match[0]);
        offset = match.index + 1;
        const frame = stack[stack.length - 1];
        if (match[0] === '"') {
          inString = true; escaped = false;
          key = frame?.kind === "object" && frame.expectingKey;
          keyText = ""; keyOverflow = false;
          const protectedValue = !key && (frame?.protected || contentKeys.has(frame?.key));
          phase = protectedValue ? "copy" : !key && frame?.rendered && frame.key === "richText" ? "markup" : "prefix";
          buffer = "";
          urlPrefix = "";
        } else if (match[0] === "{" || match[0] === "[") {
          if (stack.length >= 128) { output.push(text.slice(offset)); passthrough = true; break; }
          stack.push({ kind: match[0] === "{" ? "object" : "array", expectingKey: match[0] === "{", key: null,
            protected: !!frame?.protected || match[0] === "[" && contentKeys.has(frame?.key),
            sourceObject: !!frame?.sourceObject || contentKeys.has(frame?.key),
            rendered: !frame?.sourceObject && !contentKeys.has(frame?.key) &&
              (!frame && renderedRoot || !!frame?.rendered || ["overviewFiles", "blob"].includes(frame?.key)) });
        } else if (match[0] === "}" || match[0] === "]") stack.pop();
        else if (frame?.kind === "object" && match[0] === ":") frame.expectingKey = false;
        else if (frame?.kind === "object" && match[0] === ",") { frame.expectingKey = true; frame.key = null; }
      } else if (phase === "copy" || phase === "markup") {
        if (escaped && offset < text.length) {
          emitString(text[offset], output); rememberKey(text[offset]); offset += 1; escaped = false;
        }
        stringEvents.lastIndex = offset;
        let match;
        while ((match = stringEvents.exec(text))) {
          if (match[0] === "\\") {
            if (match.index + 1 === text.length) { escaped = true; break; }
            stringEvents.lastIndex = match.index + 2;
          } else break;
        }
        const end = !match || escaped ? text.length : match.index;
        const value = text.slice(offset, end);
        emitString(value, output); rememberKey(value); offset = end;
        if (match && !escaped) {
          if (phase === "markup") { output.push(finishMarkup()); buffer = ""; }
          output.push('"'); offset += 1; inString = false;
          const frame = stack[stack.length - 1];
          if (key && frame) {
            try { frame.key = keyOverflow ? null : JSON.parse('"' + keyText + '"'); } catch (_) { frame.key = null; }
          }
        }
      } else {
        const character = text[offset];
        if (phase === "authority" && !escaped && /[/\\?#\s]/.test(character)) {
          output.push(rewriteAuthority(buffer)); buffer = ""; phase = "copy";
          continue;
        }
        if (character === '"' && !escaped) {
          output.push(phase === "authority" ? rewriteAuthority(buffer) : buffer, '"');
          buffer = ""; inString = false; offset += 1;
          const frame = stack[stack.length - 1];
          if (key && frame) {
            try { frame.key = keyOverflow ? null : JSON.parse('"' + keyText + '"'); } catch (_) { frame.key = null; }
          }
          continue;
        }
        buffer += character; rememberKey(character); offset += 1;
        escaped = character === "\\" && !escaped;
        if (phase === "prefix") {
          const normalized = buffer.replaceAll("\\/", "/");
          if (/^(?:https?:|wss?:)?\/\/$/i.test(normalized)) {
            urlPrefix = normalized;
            output.push(buffer); buffer = ""; phase = "authority"; escaped = false;
          } else if (!["http://", "https://", "ws://", "wss://", "//"].some((prefix) => prefix.startsWith(normalized.toLowerCase())) &&
            !["http:\\/\\/", "https:\\/\\/", "ws:\\/\\/", "wss:\\/\\/", "\\/\\/"].some((prefix) => prefix.startsWith(buffer.toLowerCase()))) {
            output.push(buffer); buffer = ""; phase = "copy";
          }
        } else if (buffer.length > 1024) { output.push(buffer); buffer = ""; phase = "copy"; }
      }
    }
    if (final) {
      if (buffer) output.push(phase === "authority" ? rewriteAuthority(buffer) : buffer);
      reset();
    }
    return output.join("");
  };
}
