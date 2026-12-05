import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

const encoder = new TextEncoder();
const variants = [
  ["main", "github.com", "github.com", "6github.com", "6github.com"],
  ["asset-optional", "githubusercontent.com", "raw.githubusercontent.com", "raw.6githubusercontent.com", "raw.6githubusercontent.com"],
];

async function run(worker, url, input, contentType, size) {
  const originalFetch = globalThis.fetch;
  const bytes = encoder.encode(input);
  let offset = 0;
  globalThis.fetch = async () => new Response(new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      controller.enqueue(bytes.subarray(offset, offset += size));
    },
  }), { headers: { "Content-Type": contentType } });
  try {
    return await (await worker.fetch(new Request(url))).text();
  } finally { globalThis.fetch = originalFetch; }
}

for (const [name, directory, host, mirror, requestHost] of variants) {
  let source = await readFile(new URL(`../${directory}/worker.js`, import.meta.url), "utf8");
  source = source.replace("const REWRITE_ASSET_LINKS_IN_BODY = false;", "const REWRITE_ASSET_LINKS_IN_BODY = true;");
  source = source.replace("const UPSTREAM_METRICS_SAMPLE_RATE = 0.01;", "const UPSTREAM_METRICS_SAMPLE_RATE = 0;");
  const worker = (await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`)).default;
  const url = `https://${requestHost}/owner/repo`;

  test(`${name}: JSON escaped quotes/backslashes keep URL values intact across chunks`, async () => {
    for (const slashCount of [0, 1, 2, 3, 8, 9]) {
      const suffix = `?value=${"\\".repeat(slashCount)}"${host}"&tail=${host}#${host}`;
      const input = JSON.stringify({ external: `https://external.example/path${suffix}`, local: `https://${host}/path${suffix}`, next: host, unicode: "中文😀" });
      const expected = JSON.stringify({ external: `https://external.example/path${suffix}`, local: `https://${mirror}/path${suffix}`, next: host, unicode: "中文😀" });
      for (const size of [1, 2, 3, 7, 31, 16384]) {
        const output = await run(worker, url, input, "application/problem+json; charset=utf-8", size);
        assert.equal(output, expected, `slashes=${slashCount}, chunk=${size}`);
        assert.deepEqual(JSON.parse(output), JSON.parse(expected));
      }
    }
  });

  test(`${name}: JavaScript string delimiter and escaped quotes protect query values`, async () => {
    const input = String.raw`const a = "https://external.example/?x=\"${host}\"&tail=${host}"; const b = 'https://${host}/?x=\'${host}\'&q="${host}"'; ` +
      "const c = `https://" + host + "/?x=\\`" + host + "\\``; " + `const d = "${host}";`;
    const expected = input.replaceAll(`https://${host}/`, `https://${mirror}/`).replace(`const d = "${host}"`, `const d = "${mirror}"`);
    for (const size of [1, 2, 5, 37, 16384]) {
      const output = await run(worker, url, input, "application/javascript", size);
      assert.equal(output, expected, `chunk=${size}`);
      assert.equal(JSON.stringify(runInNewContext(output + "[a,b,c,d]")), JSON.stringify(runInNewContext(expected + "[a,b,c,d]")));
    }
  });

  test(`${name}: HTML backslash does not escape the attribute closing quote`, async () => {
    const input = `<a href="https://external.example/?x=\\" data-host="${host}">${host}</a>`;
    const expected = `<a href="https://external.example/?x=\\" data-host="${mirror}">${mirror}</a>`;
    for (const size of [1, 2, 7, 16384]) {
      assert.equal(await run(worker, url, input, "text/html", size), expected, `chunk=${size}`);
    }
  });

  test(`${name}: even backslashes close a JSON string and do not swallow the next domain`, async () => {
    const input = JSON.stringify({ url: "https://external.example/?tail=" + "\\".repeat(4), next: `https://${host}/next` });
    const expected = JSON.stringify({ url: "https://external.example/?tail=" + "\\".repeat(4), next: `https://${mirror}/next` });
    for (const size of [1, 3, 9, 16384]) {
      assert.equal(await run(worker, url, input, "application/json", size), expected);
    }
  });

  test(`${name}: plain string escapes and long repeated host tokens are chunk independent`, async () => {
    const long = "a".repeat(300) + (host + ".").repeat(40);
    const input = JSON.stringify({ note: "\\".repeat(6), quote: `\\\"${host}`, next: `https://${host}/?q='${host}'`, long });
    const expected = JSON.stringify({ note: "\\".repeat(6), quote: `\\\"${host}`, next: `https://${mirror}/?q='${host}'`, long });
    for (const size of [1, 2, 3, 31, 4096]) {
      assert.equal(await run(worker, url, input, "application/json", size), expected, `chunk=${size}`);
    }
  });

  test(`${name}: long escaped URL query streams before EOF and cancellation reaches upstream`, async () => {
    const first = `{"url":"https://external.example/?x=\\"${host}\\"&tail=` + "a".repeat(65536);
    let controller;
    let canceled = false;
    const upstream = new Response(new ReadableStream({
      start(value) { controller = value; controller.enqueue(encoder.encode(first)); },
      cancel() { canceled = true; },
    }), { headers: { "Content-Type": "application/json" } });
    const fetch = globalThis.fetch;
    let response;
    try {
      globalThis.fetch = async () => upstream;
      response = await worker.fetch(new Request(url));
    } finally { globalThis.fetch = fetch; }
    const reader = response.body.getReader();
    assert.equal(new TextDecoder().decode((await reader.read()).value), first);
    controller.enqueue(encoder.encode(`","next":"https://${host}/next"}`));
    assert.equal(new TextDecoder().decode((await reader.read()).value), `","next":"https://${mirror}/next"}`);
    await reader.cancel();
    assert.equal(canceled, true);
  });
}
