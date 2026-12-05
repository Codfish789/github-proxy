function isHostCharacter(code) {
  return code === 45 || code === 46 ||
    (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function rewriteTextStream(body, host, method, contentType, rewriteOverride) {
  const reader = body.getReader();
  const preserve = contentType === "preserve";
  const decoder = preserve ? null : new TextDecoder();
  const encoder = preserve ? null : new TextEncoder();
  const rewriteChunk = rewriteOverride || (preserve ? (text) => text : createBodyTextRewriter(contentType));
  let cancelled = false;

  return new ReadableStream({
    async pull(controller) {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (cancelled) return;
          const text = preserve ? done ? null : value : rewriteChunk(done ? decoder.decode() : decoder.decode(value, { stream: true }), done);
          if (text?.length) controller.enqueue(preserve ? text : encoder.encode(text));
          if (done) {
            reader.releaseLock();
            controller.close();
          }
          if (done || text) return;
        }
      } catch (error) {
        if (cancelled) return;
        logUpstreamFailure(host, method, "body-stream");
        controller.error(error);
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
    },
    cancel(reason) {
      cancelled = true;
      return reader.cancel(reason).finally(() => reader.releaseLock());
    },
  });
}
