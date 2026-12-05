import assert from "node:assert/strict";
import test from "node:test";
import { analyzeRows } from "../scripts/analyze-logs.mjs";

test("log summary deduplicates requests, associates errors and never exposes private data", () => {
  const event = {
    timestamp: "2026-10-12T03:00:00Z", source: { message: "private-error" },
    $metadata: { type: "cf-worker-event", requestId: "private-id" },
    $workers: { scriptName: "proxy", outcome: "canceled", wallTimeMs: 80, cpuTimeMs: 2,
      event: { request: { url: "https://marketplace-images.6githubusercontent.com/private-path?sig=private-signature", headers: { cookie: "private-cookie" } }, response: { status: 502 } } },
  };
  const error = {
    ...event, $metadata: { ...event.$metadata, type: "cf-worker" },
    source: { event: "proxy_upstream_error", host: "marketplace-images.githubusercontent.com", reason: "invalid-status", status: 618,
      responseStatus: 502, attempts: 1, elapsedMs: 30, version: "2026-10-12.2.abcdef", url: "private-url" },
  };
  const metric = { ...error, source: { message: JSON.stringify({ event: "proxy_upstream_metrics", host: "github.com", status: 200, attempts: 1, cacheStatus: "HIT", elapsedMs: 5 }) } };
  const summary = analyzeRows([event, event, error, error, metric]);
  assert.equal(summary.inputRows, 5);
  assert.equal(summary.uniqueRequests, 1);
  assert.equal(summary.duplicateEventRows, 1);
  assert.equal(summary.requests.outcomes.canceled, 1);
  assert.equal(summary.errors.records, 1);
  assert.equal(Object.values(summary.errors.groups)[0].matchedRequests, 1);
  assert.equal(summary.sampledMetrics.cacheCounts.HIT, 1);
  assert.equal(summary.requests.cpuMs.median, 2);
  assert.equal(JSON.stringify(summary).includes("private"), false);
});

test("missing IDs remain distinct and malicious classifications are not echoed", () => {
  const row = { source: {}, $metadata: { type: "cf-worker-event" }, $workers: { outcome: "private-message", event: { request: { url: "https://private-host.example/private-path" } } } };
  const summary = analyzeRows([row, row, { source: { event: "proxy_upstream_error", host: "private.example", reason: "private-error", version: "private?token" } }]);
  assert.equal(summary.uniqueRequests, 2);
  assert.equal(summary.missingRequestId, 2);
  assert.equal(summary.requests.statuses.unknown, 2);
  assert.equal(summary.requests.cpuMs.median, null);
  assert.equal(JSON.stringify(summary).includes("private"), false);
});
