// Only aggregate counters leave this tool. Never print requests, IDs, cookies or signatures.
import { readFile, readdir } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const reasons = new Set(["http", "network", "timeout", "cancelled", "invalid-status", "expired-release-link", "response-processing", "body-stream", "image-type", "image-processing"]);
const outcomes = new Set(["ok", "canceled", "exception", "exceededCpu", "exceededMemory", "unknown"]);
const caches = new Set(["HIT", "MISS", "EXPIRED", "STALE", "BYPASS", "REVALIDATED", "UPDATING", "DYNAMIC", "NONE", "UNKNOWN"]);
const increment = (map, key) => { map[key] = (map[key] || 0) + 1; };
const countMap = () => Object.create(null);
const number = (value) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const status = (value) => Number.isInteger(value) && value >= 100 && value <= 999 ? value : null;
const version = (value) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}\.\d+(?:\.[a-f0-9]{6,64})?$/.test(value) ? value : "unversioned";

function distribution(values) {
  values.sort((a, b) => a - b);
  const at = (p) => values.length ? values[Math.max(0, Math.ceil(values.length * p) - 1)] : null;
  return { samples: values.length, median: at(0.5), p95: at(0.95) };
}

function category(value) {
  let host;
  try { host = new URL(value).hostname; } catch { return "unknown"; }
  if (host === "githubassets.com" || host.endsWith(".githubassets.com") || host === "ghassets.6github.com" || host.endsWith("-ghassets.6github.com")) return "static-assets";
  if (host === "github.com" || host === "6github.com") return "main";
  if (host === "api.github.com" || host === "api.6github.com") return "api";
  if (host === "collector.github.com" || host === "collector.6github.com") return "collector";
  for (const prefix of ["release-assets", "marketplace-images", "camo", "raw", "avatars"]) {
    if (host === `${prefix}.githubusercontent.com` || host === `${prefix}.6githubusercontent.com`) return prefix;
  }
  return "other";
}

function diagnostic(source) {
  if (!source || typeof source !== "object") return null;
  if (source.event !== "proxy_upstream_error" && source.event !== "proxy_upstream_metrics") {
    try { source = JSON.parse(source.message); } catch { return null; }
  }
  if (source?.event !== "proxy_upstream_error" && source?.event !== "proxy_upstream_metrics") return null;
  return {
    event: source.event, reason: reasons.has(source.reason) ? source.reason : "unknown",
    status: status(source.status), upstreamStatus: status(source.upstreamStatus), responseStatus: status(source.responseStatus),
    attempts: Number.isInteger(source.attempts) && source.attempts >= 1 && source.attempts <= 2 ? source.attempts : null,
    elapsedMs: number(source.elapsedMs), cacheStatus: caches.has(source.cacheStatus) ? source.cacheStatus : "unknown",
    version: version(source.version), category: category(`https://${source.host}`),
  };
}

export function analyzeRows(rows) {
  const requests = new Map();
  const errors = [];
  const metrics = [];
  const seen = new Set();
  let eventRows = 0;
  let missingRequestId = 0;
  let first = Infinity;
  let last = -Infinity;
  for (const [index, row] of rows.entries()) {
    const worker = row?.$workers || {};
    const id = row?.$metadata?.requestId;
    const key = id ? `${worker.scriptName || "unknown"}\0${id}` : `missing:${index}`;
    const timestamp = Date.parse(row?.timestamp);
    if (Number.isFinite(timestamp)) { first = Math.min(first, timestamp); last = Math.max(last, timestamp); }
    const log = diagnostic(row?.source);
    if (log) {
      const signature = key + JSON.stringify(log);
      if (!seen.has(signature)) { seen.add(signature); (log.event === "proxy_upstream_error" ? errors : metrics).push({ key, ...log }); }
      continue;
    }
    if (!worker.event?.request || row?.$metadata?.type !== "cf-worker-event") continue;
    eventRows += 1;
    if (!id) missingRequestId += 1;
    const entry = {
      status: status(worker.event.response?.status), outcome: outcomes.has(worker.outcome) ? worker.outcome : "unknown",
      category: category(worker.event.request.url), cpuMs: number(worker.cpuTimeMs), wallMs: number(worker.wallTimeMs),
    };
    const previous = requests.get(key);
    if (!previous || entry.status !== null || previous.status === null) requests.set(key, entry);
  }
  const statuses = countMap(), outcomeCounts = countMap(), groups = countMap();
  const cpu = [], wall = [];
  for (const entry of requests.values()) {
    increment(statuses, entry.status ?? "unknown"); increment(outcomeCounts, entry.outcome);
    const group = groups[entry.category] ||= { requests: 0, statuses: countMap(), canceled: 0 };
    group.requests += 1; increment(group.statuses, entry.status ?? "unknown");
    if (entry.outcome === "canceled") group.canceled += 1;
    if (entry.cpuMs !== null) cpu.push(entry.cpuMs);
    if (entry.wallMs !== null) wall.push(entry.wallMs);
  }
  const errorGroups = countMap();
  for (const entry of errors) {
    const key = `${entry.version}|${entry.category}|${entry.reason}|upstream=${entry.status ?? "unknown"}|response=${entry.responseStatus ?? "unknown"}|attempts=${entry.attempts ?? "unknown"}`;
    const group = errorGroups[key] ||= { records: 0, matchedRequests: 0 };
    group.records += 1;
    if (requests.has(entry.key)) group.matchedRequests += 1;
  }
  const cacheCounts = countMap(), attempts = countMap(), versions = countMap();
  const headerTimes = [];
  for (const entry of metrics) {
    increment(cacheCounts, entry.cacheStatus); increment(attempts, entry.attempts ?? "unknown"); increment(versions, entry.version);
    if (entry.elapsedMs !== null) headerTimes.push(entry.elapsedMs);
  }
  return {
    inputRows: rows.length, eventRows, uniqueRequests: requests.size, duplicateEventRows: eventRows - requests.size, missingRequestId,
    timeRangeUtc: { first: Number.isFinite(first) ? new Date(first).toISOString() : null, last: Number.isFinite(last) ? new Date(last).toISOString() : null },
    requests: { statuses, outcomes: outcomeCounts, categories: groups, cpuMs: distribution(cpu), wallMs: distribution(wall) },
    errors: { records: errors.length, groups: errorGroups },
    sampledMetrics: { records: metrics.length, cacheCounts, attempts, versions, headerMs: distribution(headerTimes) },
    notes: ["Canceled requests are separate from HTTP failures.", "Sampled cache metrics do not establish the global hit rate.", "Header/wall timing is not the client's full download duration.", "Unversioned logs cannot verify the new deployment."],
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const directory = resolve(process.argv[2] || "logs");
  const files = (await readdir(directory)).filter((name) => name.endsWith(".json")).sort();
  const rows = [];
  for (const file of files) {
    const parsed = JSON.parse(await readFile(resolve(directory, file), "utf8"));
    if (!Array.isArray(parsed)) throw new Error("Expected an array of log records");
    rows.push(...parsed);
  }
  console.log(JSON.stringify(analyzeRows(rows), null, 2));
}
