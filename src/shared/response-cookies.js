function rewriteResponseCookies(headers, clientUrl, originHost) {
  const cookies = typeof headers.getSetCookie === "function" ? headers.getSetCookie()
    : typeof headers.getAll === "function" ? headers.getAll("Set-Cookie")
    : headers.has("Set-Cookie") ? [headers.get("Set-Cookie")] : [];
  headers.delete("Set-Cookie");
  for (const cookie of cookies) {
    const parts = cookie.split(";");
    const [rawName, ...value] = parts[0].split("=");
    const name = rawName.trim();
    if (!name || isCredentialCookie(name, value.join("=").trim())) continue;
    let valid = true;
    for (let i = 1; i < parts.length; i += 1) {
      if (!/^\s*domain\s*=/i.test(parts[i])) continue;
      const match = parts[i].match(/^\s*domain\s*=\s*(\.?)(([a-z0-9-]+\.)*[a-z0-9-]+)\s*$/i);
      if (!match || /^__Host-/i.test(name)) { valid = false; break; }
      const domain = match[2].toLowerCase();
      if (originHost !== domain && !originHost.endsWith("." + domain)) { valid = false; break; }
      const mirror = originHostToMirrorHost(domain);
      if (!isValidHostname(mirror) || mirror === domain || clientUrl.hostname !== mirror && !clientUrl.hostname.endsWith("." + mirror)) {
        valid = false;
        break;
      }
      parts[i] = ` Domain=${match[1]}${mirror}`;
    }
    if (valid) headers.append("Set-Cookie", parts.join(";"));
  }
}
