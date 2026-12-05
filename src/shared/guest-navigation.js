function guestNavigationResponse(url, method) {
  // Exact client schema: public users have no account/create/agent menus.
  // This is a separate mirror endpoint, not a replacement for an upstream error.
  const payload = {
    nav_menu: {}, user_menu: {}, create_menu: { showDocs: false },
    agents_menu: {}, account_switch_dialog: {}, mode: "public-only",
  };
  const types = url.searchParams.getAll("type");
  const valid = types.length <= 1 && (!types.length || Object.hasOwn(payload, types[0]) && types[0] !== "mode");
  const status = valid ? 200 : 400;
  const value = valid ? types.length ? payload[types[0]] : payload : { error: "Unsupported guest navigation menu" };
  return new Response(method === "HEAD" ? null : JSON.stringify(value), { status, headers: {
    "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-store",
    "X-Proxy-Version": PROXY_VERSION, "X-Proxy-Mode": "public-only",
  } });
}

function adaptGuestNavigation(content) {
  try {
    const data = JSON.parse(content);
    const props = data?.props;
    // Only the known logged-out shape. Never infer guest state from a missing owner.
    if (!ENABLE_GUEST_NAVIGATION || props?.owner !== null || typeof props.payloadsUrl !== "string") return content;
    const url = new URL(props.payloadsUrl, "https://" + ORIGIN_MAIN_DOMAIN);
    if (url.origin !== "https://" + ORIGIN_MAIN_DOMAIN || url.pathname !== "/_global-navigation/payloads.json") return content;
    if (props.notifications?.fetchIndicatorEnabled !== false || props.copilot?.show !== false || props.commandPalette !== null) return content;
    props.payloadsUrl = LOCAL_GUEST_NAVIGATION_PATH + "?v=1";
    return JSON.stringify(data).replaceAll("<", "\\u003c");
  } catch (_) { return content; }
}
