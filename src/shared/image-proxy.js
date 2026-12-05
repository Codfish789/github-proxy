async function handleImageProxy(request, clientUrl, config) {
  if (!["GET", "HEAD"].includes(request.method)) return imageProxyError(405, "Image requests require GET or HEAD");
  const target = clientUrl.pathname.slice(IMAGE_PROXY_PATH.length);
  const slash = target.indexOf("/");
  const host = slash < 0 ? target : target.slice(0, slash);
  // Exact public media hosts only; never accept arbitrary URLs, ports, userinfo or IPs.
  if (imageOriginHost(host) !== host) return imageProxyError(400, "Invalid image host");
  let url = new URL("https://" + host + (slash < 0 ? "/" : target.slice(slash)) + clientUrl.search);
  try {
    const headers = new Headers();
    for (const name of ["Accept", "Accept-Encoding", "Range", "If-Range", "If-None-Match", "If-Modified-Since", "If-Match", "If-Unmodified-Since", "User-Agent"]) {
      if (request.headers.has(name)) headers.set(name, request.headers.get(name));
    }
    for (let redirects = 0; ; redirects += 1) {
      const upstreamRequest = new Request(url, { method: request.method, headers, redirect: "manual", signal: request.signal });
      if (hasCredentials(upstreamRequest, url)) return publicOnlyError();
      const response = await fetchUpstream(upstreamRequest, publicCacheOptions(upstreamRequest, url, config), config);
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("Location");
        discardResponseBody(response);
        if (redirects === 3 || !location) return imageProxyError(502, "Image redirect limit reached");
        const next = new URL(location, url);
        if (next.protocol !== "https:" || next.username || next.password || next.port || imageOriginHost(next.hostname) !== next.hostname) {
          return imageProxyError(502, "Unsupported image redirect");
        }
        url = next; continue;
      }
      const type = (response.headers.get("Content-Type") || "").split(";", 1)[0].trim().toLowerCase();
      if (response.status !== 304 && (response.status < 200 || response.status >= 300 || isNullBodyStatus(response.status) || !/^image\/[a-z0-9!#$&^_.+-]+$/.test(type))) {
        discardResponseBody(response);
        if (response.status >= 200 && response.status < 300) {
          logUpstreamFailure(url.hostname, request.method, "image-type", response.status, {
            responseStatus: 502, ...upstreamDiagnostics(response),
          });
        }
        return imageProxyError(response.status >= 400 && response.status <= 599 ? response.status : 502, "Upstream image unavailable");
      }
      const result = new Headers(response.headers);
      for (const name of [
        "Set-Cookie", "Content-Security-Policy-Report-Only",
        "X-Content-Security-Policy", "X-WebKit-CSP", "Refresh", "Access-Control-Allow-Credentials",
      ]) {
        result.delete(name);
      }
      // SVG may be opened as a document as well as embedded: disable scripts/forms.
      result.set("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox");
      result.set("X-Content-Type-Options", "nosniff");
      result.set("Cross-Origin-Resource-Policy", "cross-origin");
      result.set("X-Proxy-Version", PROXY_VERSION);
      result.set("X-Proxy-Mode", "image");
      const body = request.method === "HEAD" || isNullBodyStatus(response.status) ? null : response.body;
      if (!body) discardResponseBody(response);
      return new Response(body, {
        status: response.status, statusText: response.statusText, headers: result,
      });
    }
  } catch (_) {
    logUpstreamFailure(url.hostname, request.method, "image-processing");
    return imageProxyError(502, "Image request failed");
  }
}

function imageProxyError(status, message) {
  return gatewayError(status, message);
}
