function createBodyTextRewriter(contentType = "", options) {
  const mime = contentType.split(";", 1)[0].trim().toLowerCase();
  if (mime === "application/json" || mime.endsWith("+json")) return createJsonUrlRewriter(options);
  if (!/^(?:application|text)\/(?:x-)?(?:java|ecma)script$/.test(mime)) return createLiteralBodyTextRewriter(options);
  return createJsUrlRewriter();
}

function createJsUrlRewriter() {
  // 单遍扫描 JavaScript/ECMAScript 响应：识别字符串引号、奇偶反斜杠、URL 分隔符与独立主机名。
  const events = new RegExp([
    String.raw`((?:\\?\/){2})([^/\\?#\s"'\x60<>]*)([^\s"'\x60<>]*)`,
    String.raw`(?<!<)([/?#][^\s"'\x60<>]*|\\)`,
    `(${HOST_TOKEN_RE.source})`,
    String.raw`(["'\x60])`,
  ].join("|"), "gi");
  const authorityEnd = /[/\\?#\s"'`<>]/g;
  const urlEnd = /[\s"'`<>\\]/g;
  let mode = "text";
  let pending = "";
  let longToken = false;
  let authority = "";
  let quote = "";
  let urlQuote = "";
  let slashes = 0;
  let backslashes = 0;
  let allowAuthority = false;
  let escaped = false;

  const rewriteAuthority = (value) => rewriteAuthorityToken(value, false);

  return (input, final) => {
    let text = pending + input;
    pending = "";
    let offset = 0;
    const parts = [];
    if (mode === "text" && longToken) {
      const prefix = text.match(HOST_HEAD_RE)?.[0] || "";
      parts.push(prefix);
      offset = prefix.length;
      if (offset === text.length && !final) return prefix;
      longToken = false;
    }
    let textEnd = text.length;
    if (!final) {
      while (textEnd > offset && text.length - textEnd <= 253 && isHostCharacter(text.charCodeAt(textEnd - 1))) textEnd -= 1;
      if (text.length - textEnd > 253) textEnd = text.length;
    }
    while (offset < text.length) {
      if (mode === "text") {
        const limit = Math.max(offset, textEnd);
        events.lastIndex = offset;
        const match = events.exec(text);
        if (!match || match.index >= limit) {
          parts.push(text.slice(offset, limit));
          pending = text.slice(limit);
          longToken = !final && limit === text.length && isHostCharacter(text.charCodeAt(text.length - 1));
          break;
        }
        const [value, absolute, hostValue, suffix, , host, delimiter] = match;
        let start = match.index;
        let end = start + value.length;
        if (host) {
          while (start > offset && end - start <= 253 && isHostCharacter(text.charCodeAt(start - 1))) start -= 1;
          while (end < text.length && end - start <= 253 && isHostCharacter(text.charCodeAt(end))) end += 1;
          if (end - start > 253) {
            while (end < text.length && isHostCharacter(text.charCodeAt(end))) end += 1;
            if (end === text.length && !final) longToken = true;
          }
          parts.push(text.slice(offset, start));
          const token = text.slice(start, end);
          parts.push(end - start > 253 ? token : rewriteHostnameToken(token));
        } else {
          parts.push(text.slice(offset, start));
          if (delimiter) {
            parts.push(value);
            if (!quote || delimiter === quote) quote = quote ? "" : delimiter;
          } else {
            urlQuote = quote;
            allowAuthority = start === 0 || !isHostCharacter(text.charCodeAt(start - 1));
            if (absolute) {
              if (allowAuthority && !suffix && end === text.length && !final && hostValue.length <= 1024) {
                parts.push(absolute);
                authority = hostValue;
                mode = "authority";
              } else {
                parts.push(absolute + (allowAuthority && hostValue.length <= 1024 ? rewriteAuthority(hostValue) : hostValue) + suffix);
                mode = "suffix";
              }
            } else {
              parts.push(value);
              const prefix = /^[\/\\]+$/.test(value);
              slashes = prefix ? (value.match(/\//g) || []).length : 2;
              backslashes = value.endsWith("\\") ? value.length - value.lastIndexOf("/") - 1 : 0;
              mode = prefix && slashes < 2 && (end === text.length && !final || value === "\\")
                ? "prefix" : "suffix";
            }
            if (mode === "suffix" && urlQuote) {
              let index = value.length;
              while (index && value[index - 1] === "\\") index -= 1;
              escaped = (value.length - index) % 2 === 1;
            }
          }
        }
        offset = end;
      } else if (mode === "prefix") {
        const character = text[offset];
        if (character === "/" || character === "\\") {
          parts.push(character);
          offset += 1;
          if (character === "\\") backslashes += 1;
          else backslashes = 0;
          if (character === "/" && ++slashes === 2) mode = allowAuthority ? "authority" : "suffix";
        } else if (urlQuote && slashes === 0) {
          // 字符串内非 URL 位置的反斜杠转义紧随其后的单个字符（支持跨块）。
          if (backslashes % 2) { parts.push(character); offset += 1; }
          mode = "text";
        } else {
          mode = /[\s"'`<>]/.test(character) ? "text" : "suffix";
        }
      } else if (mode === "authority") {
        authorityEnd.lastIndex = offset;
        const match = authorityEnd.exec(text);
        const end = match ? match.index : text.length;
        if (authority.length + end - offset > 1024) {
          parts.push(authority, text.slice(offset, end));
          authority = "";
          mode = "suffix";
        } else authority += text.slice(offset, end);
        offset = end;
        if (!match) break;
        if (mode === "authority") { parts.push(rewriteAuthority(authority)); authority = ""; }
        mode = /[\s"'`<>]/.test(text[offset]) ? "text" : "suffix";
      } else {
        let end = offset;
        if (escaped) { end += 1; escaped = false; }
        urlEnd.lastIndex = end;
        let match;
        while ((match = urlEnd.exec(text))) {
          const character = match[0];
          if (urlQuote) {
            if (character === "\\") {
              if (match.index + 1 === text.length) { escaped = true; break; }
              urlEnd.lastIndex = match.index + 2;
              continue;
            }
            if ((character === '"' || character === "'" || character === "`") && character !== urlQuote) continue;
          } else if (character === "\\") continue;
          break;
        }
        if (!match || escaped) end = text.length;
        else { end = match.index; mode = "text"; }
        parts.push(text.slice(offset, end));
        offset = end;
      }
    }
    if (final) {
      if (mode === "authority") parts.push(rewriteAuthority(authority));
      mode = "text"; pending = ""; longToken = false; authority = ""; quote = ""; urlQuote = "";
      slashes = 0; backslashes = 0; allowAuthority = false; escaped = false;
    }
    return parts.join("");
  };
}
