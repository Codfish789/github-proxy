// Node-only adapter around Cloudflare's lol-html WASM parser. Production uses native HTMLRewriter.
import { HTMLRewriter as WasmRewriter } from "html-rewriter-wasm";
import { webcrypto } from "node:crypto";
globalThis.crypto ||= webcrypto;

globalThis.HTMLRewriter = class {
  handlers = [];
  documentHandlers = [];
  on(selector, handler) { this.handlers.push([selector, handler]); return this; }
  onDocument(handler) { this.documentHandlers.push(handler); return this; }
  transform(response) {
    if (!response.body) return response;
    const reader = response.body.getReader();
    let output = [];
    let canceled = false;
    let busy = Promise.resolve();
    const parser = new WasmRewriter((chunk) => output.push(chunk.slice()));
    for (const [selector, handler] of this.handlers) parser.on(selector, handler);
    for (const handler of this.documentHandlers) parser.onDocument(handler);
    return new Response(new ReadableStream({
      async pull(controller) {
        busy = (async () => {
          try {
            while (true) {
              const { value, done } = await reader.read();
              if (canceled) return;
              if (done) await parser.end();
              else await parser.write(value);
              if (canceled) return;
              for (const bytes of output) controller.enqueue(bytes);
              const emitted = output.length;
              output = [];
              if (done) { parser.free(); reader.releaseLock(); controller.close(); }
              if (done || emitted) return;
            }
          } catch (error) {
            if (canceled) return;
            parser.free(); controller.error(error);
            await reader.cancel().catch(() => {}); reader.releaseLock();
          }
        })();
        await busy;
      },
      async cancel(reason) {
        canceled = true;
        await reader.cancel(reason);
        await busy;
        parser.free(); reader.releaseLock();
      },
    }), response);
  }
};
