// 本地模拟回源，不访问 GitHub。可传入基准 Git ref，例如 npm run bench -- fdfa43e。
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { performance } from "node:perf_hooks";
import current from "../github.com/worker.js";
import "./node-html-rewriter.mjs";

const ref = process.argv[2] || "HEAD";
const fromFile = ref === "--file";
if (fromFile && !process.argv[3]) throw new Error("Usage: node scripts/benchmark.mjs --file <baseline-worker.js>");
const source = fromFile ? await readFile(process.argv[3], "utf8")
  : execFileSync("git", ["show", `${ref}:github.com/worker.js`], { encoding: "utf8" });
const baseline = (await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`)).default;
const encoder = new TextEncoder();
const line = '<p>Repository content 中文</p><a href="https://github.com/owner/repo">code</a><img src="https://avatars.githubusercontent.com/u/1">\n';
const request = new Request("https://6github.com/owner/repo");
const originalFetch = globalThis.fetch;
const results = [];
const median = (values) => +values.sort((a, b) => a - b)[Math.floor(values.length / 2)].toFixed(2);

try {
  const scenarios = [
    ...[[128 * 1024, 0], [1024 * 1024, 0], [256 * 1024, 10]].map(([size, delay]) => ({
      scenario: "html", delay, chunkSize: 16384,
      bytes: encoder.encode(line.repeat(Math.ceil(size / encoder.encode(line).length))),
    })),
    ...[4096, 8192, 16384].map((size) => ({
      scenario: "long-token+!", delay: 0, chunkSize: size + 1,
      bytes: encoder.encode("A".repeat(size) + "!"),
    })),
  ];
  for (const { scenario, delay, chunkSize, bytes } of scenarios) {
    for (const [name, worker] of [[fromFile ? "baseline:file" : `baseline:${ref}`, baseline], ["working-tree", current]]) {
      const first = [];
      const total = [];
      for (let run = 0; run < 7; run += 1) {
        globalThis.fetch = async () => {
          let offset = 0;
          return new Response(new ReadableStream({
            async pull(controller) {
              if (offset >= bytes.length) return controller.close();
              if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
              controller.enqueue(bytes.subarray(offset, offset += chunkSize));
            },
          }), { headers: { "Content-Type": "text/html; charset=utf-8" } });
        };
        const start = performance.now();
        const response = await worker.fetch(request);
        const reader = response.body.getReader();
        await reader.read();
        const firstMs = performance.now() - start;
        while (!(await reader.read()).done) { /* 排空响应，计入完整处理时间 */ }
        if (run >= 2) {
          first.push(firstMs);
          total.push(performance.now() - start);
        }
      }
      results.push({ worker: name, scenario, inputKiB: +(bytes.length / 1024).toFixed(1), upstreamChunkDelayMs: delay,
        firstBodyMs: median(first), totalMs: median(total) });
    }
  }
} finally {
  globalThis.fetch = originalFetch;
}
console.table(results);
console.log("Node.js 本地模拟、中位数；用于比较首块延迟与总处理开销，不代表线上网络或吞吐量。");
