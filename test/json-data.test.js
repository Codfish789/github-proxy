import assert from "node:assert/strict";
import test from "node:test";
import worker from "../github.com/worker.js";

test("JSON repository names, paths, keys and source content survive while URL fields are mirrored", async () => {
  const input = { tree: { items: [{ name: "github.com", path: "github.com" }, { name: "githubusercontent.com", path: "githubusercontent.com" }] },
    "github.com": "github.com", title: "Visit https://github.com in prose", path: "github.com:443/file",
    source: "https://github.com/file", content: "const origin = 'https://github.com';", rawLines: ["https://github.com", "github.com"],
    html: '<a href="https://github.com">github.com</a>', url: "https://github.com/a?value=github.com", raw_url: "https://raw.githubusercontent.com/a" };
  const expected = { ...input, url: "https://6github.com/a?value=github.com", raw_url: "https://raw.6githubusercontent.com/a" };
  const fetch = globalThis.fetch;
  try {
    for (const size of [1, 2, 7, 4096]) {
      const bytes = new TextEncoder().encode(JSON.stringify(input)); let offset = 0;
      globalThis.fetch = async () => new Response(new ReadableStream({ pull(c) {
        if (offset >= bytes.length) return c.close(); c.enqueue(bytes.subarray(offset, offset += size));
      } }), { headers: { "Content-Type": "application/json" } });
      const response = await worker.fetch(new Request("https://6github.com/owner/repo"));
      assert.deepEqual(await response.json(), expected, `chunk=${size}`);
    }
  } finally { globalThis.fetch = fetch; }
});

test("JSON strings that contain non-URL text and escaped field keys remain intact", async () => {
  const input = '{"cont\\u0065nt":"https://github.com/source", "link":"https:\\/\\/github.com\\/a?x=\\"github.com\\"", "name":"github.com"}';
  const fetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(input, { headers: { "Content-Type": "application/json" } });
  try {
    const response = await worker.fetch(new Request("https://6github.com/owner/repo"));
    assert.equal(await response.text(), input.replace("https:\\/\\/github.com", "https:\\/\\/6github.com"));
  } finally { globalThis.fetch = fetch; }
});
