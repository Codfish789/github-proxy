const RENDERED_TAG_RE = /([a-z][a-z0-9:-]*)\b/iy;

// GitHub richText is rendered Markdown HTML, unlike rawLines/content/source.
// Rewrite real URL attributes only: preserve code examples, text, comments and raw-text nodes.
function rewriteRenderedHtmlUrls(html, sameOriginImages = ENABLE_SAME_ORIGIN_IMAGES) {
  const parts = [];
  let copied = 0, offset = 0;
  while (offset < html.length) {
    const start = html.indexOf("<", offset);
    if (start < 0) break;
    if (html.startsWith("<!--", start)) {
      const end = html.indexOf("-->", start + 4);
      offset = end < 0 ? html.length : end + 3; continue;
    }
    RENDERED_TAG_RE.lastIndex = start + 1;
    const tag = RENDERED_TAG_RE.exec(html);
    if (!tag) { offset = start + 1; continue; }
    let at = start + 1 + tag[0].length;
    let end = at, quote = "";
    for (; end < html.length; end += 1) {
      const character = html[end];
      if (quote) { if (character === quote) quote = ""; }
      else if (character === '"' || character === "'") quote = character;
      else if (character === ">") break;
    }
    if (end === html.length) break;
    while (at < end) {
      while (at < end && /[\s/]/.test(html[at])) at += 1;
      const nameStart = at;
      while (at < end && !/[\s=/>]/.test(html[at])) at += 1;
      const name = html.slice(nameStart, at).toLowerCase();
      while (at < end && /\s/.test(html[at])) at += 1;
      if (html[at] !== "=") { if (at === nameStart) at += 1; continue; }
      at += 1;
      while (at < end && /\s/.test(html[at])) at += 1;
      const delimiter = html[at] === '"' || html[at] === "'" ? html[at++] : "";
      const valueStart = at;
      while (at < end && (delimiter ? html[at] !== delimiter : !/\s/.test(html[at]))) at += 1;
      const value = html.slice(valueStart, at);
      if (["href", "src", "poster", "srcset"].includes(name)) {
        const imageAttribute = name === "poster" || name === "srcset" || name === "src" && /^(?:img|input)$/i.test(tag[0]);
        const rewritten = name === "srcset" ? sameOriginImageSrcset(value, sameOriginImages) :
          (imageAttribute || name === "href" ? sameOriginImageUrl(value, imageAttribute, imageAttribute, sameOriginImages) : null) || rewriteRenderedUrl(value);
        if (rewritten !== value) { parts.push(html.slice(copied, valueStart), rewritten); copied = at; }
      }
      if (delimiter) at += 1;
    }
    offset = end + 1;
    if (tag[0].toLowerCase() === "plaintext") { offset = html.length; continue; }
    if (/^(?:script|style|textarea|xmp|plaintext)$/i.test(tag[0])) {
      const close = new RegExp(`</${tag[0]}(?:[\\s/>])`, "gi");
      close.lastIndex = offset;
      const match = close.exec(html);
      offset = match ? match.index : html.length;
    }
  }
  if (!copied) return html;
  parts.push(html.slice(copied));
  return parts.join("");
}

function rewriteRenderedUrl(value) {
  const match = value.match(/^(\s*(?:https?:)?\/\/)([^/\\?#\s]+)([\s\S]*)$/i);
  if (!match || match[2].length > 1024) return value;
  return match[1] + rewriteAuthorityToken(match[2], false) + match[3];
}
