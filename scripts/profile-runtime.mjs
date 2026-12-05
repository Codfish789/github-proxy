// Profile only synthetic content in local workerd; never fetch production or log URLs.
import { readFile } from "node:fs/promises";
import { Miniflare } from "miniflare";

if (!globalThis.WebSocket) throw new Error("Runtime profiling requires Node.js 22+ (Node.js 24 recommended).");
const { compatibilityDate } = JSON.parse(await readFile(new URL("../workers.manifest.json", import.meta.url), "utf8"));
const line = '<p>Repository content</p><a href="https://github.com/owner/repo">code</a><img src="https://avatars.githubusercontent.com/u/1">\n';
const body = line.repeat(Math.ceil(1024 * 1024 / line.length));
const fixtures = [["working-tree", new URL("../github.com/worker.js", import.meta.url)]];
if (process.argv[2] === "--file" && process.argv[3]) fixtures.unshift(["baseline:file", process.argv[3]]);

function connect(url) {
  const socket = new WebSocket(url);
  const waiting = new Map();
  let id = 0;
  socket.addEventListener("message", ({ data }) => {
    const message = JSON.parse(data);
    const pending = waiting.get(message.id);
    if (pending) { waiting.delete(message.id); clearTimeout(pending.timeout); message.error ? pending.reject(new Error(message.error.message)) : pending.resolve(message.result); }
  });
  const ready = new Promise((resolve, reject) => { socket.addEventListener("open", resolve, { once: true }); socket.addEventListener("error", reject, { once: true }); });
  return {
    ready,
    call(method, params = {}) {
      return new Promise((resolve, reject) => {
        const key = ++id;
        const timeout = setTimeout(() => { waiting.delete(key); reject(new Error(`Inspector timed out: ${method}`)); }, 10000);
        waiting.set(key, { resolve, reject, timeout });
        socket.send(JSON.stringify({ id: key, method, params }));
      });
    },
    close() { socket.close(); },
  };
}

for (const [name, path] of fixtures) {
  const source = (await readFile(path, "utf8")).replace("const UPSTREAM_METRICS_SAMPLE_RATE = 0.01;", "const UPSTREAM_METRICS_SAMPLE_RATE = 0;");
  const mock = `
    const fixture = new TextEncoder().encode(${JSON.stringify(body)});
    globalThis.fetch = async () => {
      let offset = 0;
      return new Response(new ReadableStream({ pull(controller) {
        if (offset >= fixture.length) return controller.close();
        controller.enqueue(fixture.slice(offset, offset += 16384));
      }}), { headers: { "Content-Type": "text/html; charset=utf-8" }});
    };
  `;
  const runtime = new Miniflare({ modules: true, script: mock + source, compatibilityDate, cf: false, inspectorPort: 0 });
  let inspector;
  try {
    const drain = async () => {
      const response = await runtime.dispatchFetch("https://6github.com/owner/repo");
      if (response.status !== 200) throw new Error(`Unexpected response ${response.status}`);
      const body = response.arrayBuffer();
      let timeout;
      try {
        await Promise.race([body, new Promise((_, reject) => {
          timeout = setTimeout(() => reject(new Error("Local runtime did not finish streaming within 15 seconds")), 15000);
        })]);
      } finally { clearTimeout(timeout); }
    };
    console.log(`Profiling ${name}: warming up local workerd...`);
    for (let i = 0; i < 5; i += 1) await drain();
    const url = await runtime.getInspectorURL();
    url.protocol = "http:";
    const targets = await (await fetch(new URL("/json/list", url))).json();
    const target = targets.find((entry) => entry.id === "core:user:");
    if (!target) throw new Error("Worker inspector target missing");
    inspector = connect(target.webSocketDebuggerUrl);
    await inspector.ready;
    await inspector.call("Runtime.enable");
    await inspector.call("Runtime.runIfWaitingForDebugger");
    console.log(`Profiling ${name}: inspector connected...`);
    for (let i = 0; i < 10; i += 1) await drain();
    await inspector.call("Profiler.enable");
    await inspector.call("Profiler.setSamplingInterval", { interval: 100 });
    await inspector.call("Profiler.start");
    console.log(`Profiling ${name}: recording...`);
    const requests = 30;
    for (let i = 0; i < requests; i += 1) await drain();
    const { profile } = await inspector.call("Profiler.stop");
    const nodes = new Map(profile.nodes.map((node) => [node.id, node]));
    const self = new Map();
    for (const [index, id] of profile.samples.entries()) {
      const frame = nodes.get(id)?.callFrame;
      const label = frame?.functionName || `(anonymous:${(frame?.lineNumber ?? -1) + 1})`;
      if (label === "(idle)") continue;
      self.set(label, (self.get(label) || 0) + (profile.timeDeltas[index] || 0) / 1000);
    }
    const sampledActiveMs = [...self.values()].reduce((sum, value) => sum + value, 0);
    console.log(JSON.stringify({ worker: name, requests, inputMiB: +(body.length / 1048576).toFixed(2),
      sampledActiveMs: +sampledActiveMs.toFixed(2), perRequestMs: +(sampledActiveMs / requests).toFixed(2),
      hotspots: [...self].sort((a, b) => b[1] - a[1]).slice(0, 6).map(([functionName, ms]) => ({ functionName, sampledMs: +ms.toFixed(2) })),
    }, null, 2));
  } finally { inspector?.close(); await runtime.dispose(); }
}
console.log("Local workerd CPU sampling with synthetic 1 MiB HTML; includes GC and runtime overhead, excludes idle samples. Not an online speed estimate.");
