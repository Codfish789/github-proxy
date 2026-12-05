import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import worker from "../github.com/worker.js";

const props = { owner: null, notifications: { fetchIndicatorEnabled: false }, copilot: { show: false },
  commandPalette: null, payloadsUrl: "/_global-navigation/payloads.json?v=8", headerLogo: { href: "/" } };
const wrap = (value, name = "global-nav-bar") => `<react-partial partial-name="${name}"><script type="application/json" data-target="react-partial.embeddedData">${JSON.stringify({ props: value })}</script><header>Public navigation</header></react-partial>`;
async function withFetch(mock, action) {
  const native = globalThis.fetch; globalThis.fetch = mock;
  try { return await action(); } finally { globalThis.fetch = native; }
}
async function render(body, size = 4096, instance = worker) {
  const bytes = new TextEncoder().encode(body); let offset = 0;
  const response = await withFetch(async () => new Response(new ReadableStream({ pull(controller) {
    if (offset === bytes.length) return controller.close();
    const end = Math.min(bytes.length, offset + size); controller.enqueue(bytes.subarray(offset, end)); offset = end;
  } }), { headers: { "Content-Type": "text/html" } }), () => instance.fetch(new Request("https://6github.com/owner/repo")));
  return response.text();
}

test("known anonymous navigation data uses the separate guest endpoint across chunks", async () => {
  for (const size of [1, 17, 4096]) {
    const html = await render(wrap(props), size);
    const data = JSON.parse(html.match(/<script[^>]*>(.*?)<\/script>/s)[1]);
    assert.equal(data.props.payloadsUrl, "/_proxy/guest-navigation?v=1");
    assert.equal(data.props.owner, null);
    assert.ok(html.includes("<header>Public navigation</header>"));
    assert.equal(html.includes("<!--ghp:"), false);
  }
});

test("signed-in, unknown, unrelated and malformed navigation shapes are untouched", async () => {
  for (const value of [{ ...props, owner: { login: "example" } }, { ...props, owner: undefined },
    { ...props, notifications: { fetchIndicatorEnabled: true } }, { ...props, copilot: { show: true } },
    { ...props, commandPalette: {} }, { ...props, payloadsUrl: "https://external.example/_global-navigation/payloads.json" },
    { ...props, payloadsUrl: "/owner/repo/unknown.json" }]) {
    assert.equal((await render(wrap(value), 1)).includes("/_proxy/guest-navigation"), false);
  }
  assert.equal(await render(wrap(props, "other-component")), wrap(props, "other-component"));
  assert.equal((await render('<react-partial partial-name="global-nav-bar"><script type="application/json" data-target="react-partial.embeddedData">{invalid}</script></react-partial>')).includes("{invalid}"), true);
});

test("guest endpoint has a complete logged-out schema, supports typed menus and does not fetch upstream", async () => {
  await withFetch(async () => { assert.fail("Guest navigation reached upstream"); }, async () => {
    const url = "https://6github.com/_proxy/guest-navigation?v=1";
    const response = await worker.fetch(new Request(url));
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("X-Proxy-Mode"), "public-only");
    assert.match(response.headers.get("Cache-Control"), /no-store/);
    assert.deepEqual(await response.json(), { nav_menu: {}, user_menu: {}, create_menu: { showDocs: false },
      agents_menu: {}, account_switch_dialog: {}, mode: "public-only" });
    const typed = await worker.fetch(new Request(url + "&type=create_menu"));
    assert.deepEqual(await typed.json(), { showDocs: false });
    assert.equal((await worker.fetch(new Request(url + "&type=unknown"))).status, 400);
    assert.equal((await worker.fetch(new Request(url + "&type=nav_menu&type=user_menu"))).status, 400);
    const head = await worker.fetch(new Request(url, { method: "HEAD" }));
    assert.equal(head.status, 200); assert.equal(head.body, null);
    assert.equal((await worker.fetch(new Request(url, { headers: { Cookie: "logged_in=yes" } }))).status, 403);
    assert.equal((await worker.fetch(new Request(url, { headers: { Authorization: "Bearer placeholder" } }))).status, 403);
  });
});

test("guest adaptation can be disabled and oversized/truncated data stays unchanged", async () => {
  let source = await readFile(new URL("../github.com/worker.js", import.meta.url), "utf8");
  source = source.replace("const ENABLE_GUEST_NAVIGATION = true;", "const ENABLE_GUEST_NAVIGATION = false;");
  const instance = (await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`)).default;
  assert.equal(await render(wrap(props), 17, instance), wrap(props));
  const long = wrap({ ...props, padding: "x".repeat(70000) });
  assert.equal(await render(long, 31), long);
  const truncated = wrap(props).split("</script>")[0];
  assert.equal(await render(truncated, 1), truncated);
});
