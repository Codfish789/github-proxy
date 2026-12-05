import assert from "node:assert/strict";
import test from "node:test";
import main from "../github.com/worker.js";
import assets from "../githubusercontent.com/worker.js";

for (const [worker, host, origin] of [[main, "6github.com", "github.com"], [assets, "raw.6githubusercontent.com", "githubusercontent.com"]]) {
  test(`${host}: anonymous cookie domains are mapped and credential/invalid domains are dropped`, async () => {
    const fetch = globalThis.fetch;
    const headers = new Headers({ "Content-Type": "application/octet-stream" });
    for (const cookie of [
      `_octo=anonymous; Domain=.${origin}; Path=/; Secure; SameSite=Lax`,
      `logged_in=no; Domain=.${origin}; Path=/; Expires=Wed, 14 Oct 2026 00:00:00 GMT`,
      "_gh_sess=anonymous; Path=/; HttpOnly; Secure",
      `user_session=placeholder; Domain=.${origin}`, `logged_in=yes; Domain=.${origin}`,
      "foreign=placeholder; Domain=.example.org", "invalid=placeholder; Domain=garbage:443",
      `__Host-test=placeholder; Domain=.${origin}`,
    ]) headers.append("Set-Cookie", cookie);
    globalThis.fetch = async () => new Response("bytes", { headers });
    try {
      const response = await worker.fetch(new Request(`https://${host}/owner/repo`));
      const cookies = response.headers.getSetCookie();
      assert.equal(cookies.length, 3);
      assert.ok(cookies[0].includes(`Domain=.${origin === "github.com" ? "6github.com" : "6githubusercontent.com"}`));
      assert.ok(cookies[1].includes("Expires=Wed, 14 Oct 2026 00:00:00 GMT"));
      assert.equal(cookies[2], "_gh_sess=anonymous; Path=/; HttpOnly; Secure");
      assert.equal(await response.text(), "bytes");
    } finally { globalThis.fetch = fetch; }
  });
}
