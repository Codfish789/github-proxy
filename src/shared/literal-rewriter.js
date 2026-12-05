function createLiteralBodyTextRewriter({ sameOriginImages = false } = {}) {
  let mode = "text";
  let pending = "";
  let longToken = false;
  let authority = "";
  let slashes = 0;
  let plainPrefix = true;
  // 单遍合并扫描：URL（//）、相对路径（/?#\）与独立域名共用同一正则引擎扫描，
  // 消除每个 URL 间隙的二次切片与正则调用；未发生改写的区间不产生中间切片。
  const context = new RegExp([
    String.raw`((?:\\?\/){2})([^/\\?#\s"'\x60<>]*)([^\s"'\x60<>]*)`,
    String.raw`(?<!<)([/?#\\][^\s"'\x60<>]*)`,
    `(${HOST_TOKEN_RE.source})`,
  ].join("|"), "gi");
  const authorityEnd = /[/\\?#\s"'`<>]/g;
  const urlEnd = /[\s"'`<>]/g;

  function rewriteAuthority(value, allowImage = true) {
    return rewriteAuthorityToken(value, sameOriginImages && allowImage);
  }

  function plain(text, final) {
    let prefix = "";
    if (longToken) {
      prefix = text.match(HOST_HEAD_RE)?.[0] || "";
      text = text.slice(prefix.length);
      if (!text && !final) return prefix;
      longToken = false;
    }
    text = pending + text;
    pending = "";
    if (!final) {
      let tailStart = text.length;
      while (tailStart > 0 && text.length - tailStart <= 253 && isHostCharacter(text.charCodeAt(tailStart - 1))) tailStart -= 1;
      const length = text.length - tailStart;
      if (length > 253) longToken = true;
      else if (length) { pending = text.slice(tailStart); text = text.slice(0, tailStart); }
    }
    let output = null;
    let copied = 0;
    context.lastIndex = 0;
    let match;
    while ((match = context.exec(text))) {
      const [value, urlPrefix, host, suffix, relative, bareHost] = match;
      const offset = match.index;
      const end = offset + value.length;
      const atEnd = end === text.length && !final;
      if (urlPrefix) {
        if (offset > 0 && isHostCharacter(text.charCodeAt(offset - 1))) {
          if (atEnd) mode = "suffix";
        } else if (atEnd && !suffix && host.length <= 1024) {
          authority = host;
          plainPrefix = urlPrefix === "//";
          mode = "authority";
          (output ||= []).push(text.slice(copied, offset), urlPrefix);
          copied = end;
        } else {
          if (atEnd) mode = "suffix";
          if (host.length <= 1024) {
            const rewritten = rewriteAuthority(host, urlPrefix === "//");
            if (rewritten !== host) {
              (output ||= []).push(text.slice(copied, offset), urlPrefix, rewritten, suffix);
              copied = end;
            }
          }
        }
      } else if (relative) {
        if (atEnd) {
          const hasToken = offset > 0 && isHostCharacter(text.charCodeAt(offset - 1));
          const slashCount = (value.match(/\//g) || []).length;
          if (!hasToken && /^[\/\\]+$/.test(value) && slashCount < 2) {
            mode = "prefix";
            slashes = slashCount;
            plainPrefix = !value.includes("\\");
          } else mode = "suffix";
        }
      } else if (bareHost) {
        let tokenStart = offset;
        let tokenEnd = end;
        while (tokenStart > copied && tokenEnd - tokenStart <= 253 && isHostCharacter(text.charCodeAt(tokenStart - 1))) tokenStart -= 1;
        while (tokenEnd < text.length && tokenEnd - tokenStart <= 253 && isHostCharacter(text.charCodeAt(tokenEnd))) tokenEnd += 1;
        if (tokenEnd - tokenStart <= 253) {
          const token = text.slice(tokenStart, tokenEnd);
          const rewritten = rewriteHostnameToken(token);
          if (rewritten !== token) {
            (output ||= []).push(text.slice(copied, tokenStart), rewritten);
            copied = tokenEnd;
          }
        }
        if (tokenEnd > context.lastIndex) context.lastIndex = tokenEnd;
      }
    }
    const result = output ? (output.push(text.slice(copied)), output.join("")) : text;
    if (mode !== "text") {
      longToken = false;
      const tail = pending;
      pending = "";
      if (mode === "authority") {
        if (authority.length + tail.length <= 1024) { authority += tail; return prefix + result; }
        const value = authority + tail;
        authority = "";
        mode = "suffix";
        return prefix + result + value;
      }
      if (mode === "prefix" && tail) mode = "suffix";
      return prefix + result + tail;
    }
    return prefix ? prefix + result : result;
  }

  return (text, final) => {
    const parts = [];
    let offset = 0;
    while (offset < text.length) {
      if (mode === "text") {
        parts.push(plain(text.slice(offset), final));
        offset = text.length;
      } else if (mode === "prefix") {
        const character = text[offset];
        if (character === "/" || character === "\\") {
          parts.push(character);
          offset += 1;
          if (character === "\\") plainPrefix = false;
          if (character === "/" && ++slashes === 2) mode = "authority";
        } else mode = /[\s"'`<>]/.test(character) ? "text" : "suffix";
      } else if (mode === "authority") {
        authorityEnd.lastIndex = offset;
        const match = authorityEnd.exec(text);
        const end = match ? match.index : text.length;
        // 不累积异常长主机或 userinfo，超过上限直接透传。
        if (authority.length + end - offset > 1024) {
          parts.push(authority, text.slice(offset, end));
          authority = "";
          mode = "suffix";
        } else authority += text.slice(offset, end);
        offset = end;
        if (!match) break;
        if (mode === "authority") { parts.push(rewriteAuthority(authority, plainPrefix)); authority = ""; }
        mode = /[\s"'`<>]/.test(text[offset]) ? "text" : "suffix";
        parts.push(text[offset++]);
      } else {
        urlEnd.lastIndex = offset;
        const match = urlEnd.exec(text);
        const end = match ? match.index + 1 : text.length;
        parts.push(text.slice(offset, end));
        offset = end;
        if (match) mode = "text";
      }
    }
    if (final) {
      if (mode === "text") parts.push(plain("", true));
      if (mode === "authority") { parts.push(rewriteAuthority(authority, plainPrefix)); authority = ""; }
      mode = "text"; pending = ""; longToken = false; authority = ""; slashes = 0; plainPrefix = true;
    }
    return parts.length === 1 ? parts[0] : parts.join("");
  };
}
