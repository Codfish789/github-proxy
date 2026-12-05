// Zero-dependency static quality, security-hygiene, architecture-boundary, IaC, and observability gate.
import { execFileSync } from "node:child_process";
import { access, readdir, readFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import vm from "node:vm";

const root = resolve(new URL("../", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const errors = [];
const fail = (message) => errors.push(message);

async function listFiles(directory, extensions) {
  const results = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) results.push(...await listFiles(full, extensions));
    else if (extensions.some((ext) => entry.name.endsWith(ext))) results.push(full);
  }
  return results.sort();
}

function checkSyntax(filePath) {
  try {
    execFileSync(process.execPath, ["--check", filePath], { stdio: "pipe" });
  } catch (error) {
    fail(`Syntax error in ${relative(root, filePath)}: ${error.stderr?.toString().trim() || error.message}`);
  }
}

// 1. Syntax check standalone JS/MJS modules & scripts.
for (const file of [
  join(root, "github.com/worker.js"),
  join(root, "githubusercontent.com/worker.js"),
  ...await listFiles(join(root, "scripts"), [".js", ".mjs"]),
  ...await listFiles(join(root, "test"), [".js", ".mjs"]),
  ...await listFiles(join(root, "site"), [".js"]),
]) {
  checkSyntax(file);
}

// 2. Syntax check shared worker fragments & scan src/ for hygiene + layer-boundary violations.
const srcFiles = await listFiles(join(root, "src"), [".js"]);
const forbiddenPatterns = [
  [/\beval\s*\(/, "forbidden eval() call"],
  [/\bnew\s+Function\s*\(/, "forbidden new Function() call"],
  [/\bdebugger\b/, "stray debugger statement"],
  [/\bconsole\.log\s*\(/, "stray console.log() in production source (use structured console.warn/info)"],
];
const pureNoIoModules = new Set([
  "src/shared/config.js",
  "src/shared/domains.js",
  "src/shared/csp.js",
  "src/shared/cors.js",
  "src/shared/response-cookies.js",
  "src/shared/image-urls.js",
  "src/shared/text-rewriter.js",
  "src/shared/literal-rewriter.js",
  "src/shared/url-rewriter.js",
  "src/shared/json-rewriter.js",
  "src/shared/rendered-html.js",
  "src/shared/html-rewriter.js",
]);
const emittedReasons = new Set();
for (const file of srcFiles) {
  const rel = relative(root, file).replaceAll("\\", "/");
  const text = await readFile(file, "utf8");
  if (text.startsWith("\uFEFF")) fail(`UTF-8 BOM found in ${rel}`);
  if (/^(?:<{7}|={7}|>{7})/m.test(text)) fail(`Merge conflict marker found in ${rel}`);
  for (const [pattern, label] of forbiddenPatterns) {
    if (pattern.test(text)) fail(`${label} in ${rel}`);
  }
  if (pureNoIoModules.has(rel) && /\bfetch\s*\(/.test(text)) {
    fail(`Layer violation: pure module ${rel} must not call fetch()`);
  }
  for (const match of text.matchAll(/logUpstreamFailure\([^,]+,\s*[^,]+,\s*"([a-z-]+)"/g)) {
    emittedReasons.add(match[1]);
  }
  if (rel.startsWith("src/shared/")) {
    try {
      new vm.Script(text, { filename: rel });
    } catch (error) {
      fail(`Syntax error in ${rel}: ${error.message}`);
    }
  }
}

// 3. Enforce single-source shared config & zero orphaned shared modules.
const mainSrc = await readFile(join(root, "src/main.worker.js"), "utf8");
const assetsSrc = await readFile(join(root, "src/assets.worker.js"), "utf8");
for (const [name, src] of [["src/main.worker.js", mainSrc], ["src/assets.worker.js", assetsSrc]]) {
  if (!/^\/\/ @include shared\/config\.js$/m.test(src)) {
    fail(`${name} must include shared/config.js as the single source of truth`);
  }
}
const referencedShared = new Set([
  ...[...mainSrc.matchAll(/^\/\/ @include (shared\/[a-z0-9-]+\.js)$/gm)].map((m) => "src/" + m[1]),
  ...[...assetsSrc.matchAll(/^\/\/ @include (shared\/[a-z0-9-]+\.js)$/gm)].map((m) => "src/" + m[1]),
]);
for (const file of srcFiles) {
  const rel = relative(root, file).replaceAll("\\", "/");
  if (rel.startsWith("src/shared/") && !referencedShared.has(rel)) {
    fail(`Orphaned shared module not included by any worker: ${rel}`);
  }
}

// 4. Verify built workers share identical config constants, have no unresolved @include, and match manifest + Wrangler IaC.
const sharedConfigKeys = [
  "ORIGIN_SCHEME",
  "ORIGIN_MAIN_DOMAIN",
  "ORIGIN_MAIN_SUFFIX",
  "MIRROR_MAIN_DOMAIN",
  "MIRROR_MAIN_SUFFIX",
  "ORIGIN_ASSET_DOMAIN",
  "MIRROR_ASSET_DOMAIN",
  "ORIGIN_GH_ASSETS_DOMAIN",
  "MIRROR_GH_ASSETS_TAG",
  "BLOCKED_ORIGIN_HOSTS",
  "BLOCKED_PATH_KEYWORDS",
  "HELP_PAGE_URL",
  "IMAGE_PROXY_PATH",
  "ENFORCE_HTTPS",
  "SERVE_LOCAL_ROBOTS_TXT",
  "CACHE_PUBLIC_ASSETS",
  "PUBLIC_CACHE_LABELS",
  "UPSTREAM_HEADER_TIMEOUT_MS",
  "UPSTREAM_RETRY_WINDOW_MS",
  "UPSTREAM_RETRY_DELAY_MS",
  "UPSTREAM_METRICS_SAMPLE_RATE",
];
function extractConstValue(source, name) {
  const match = source.match(new RegExp(`^const\\s+${name}\\s*=\\s*([\\s\\S]*?);`, "m"));
  if (!match) return null;
  return match[1].replace(/\/\/.*$/gm, "").replace(/\s+/g, " ").replace(/,\s*\]/g, "]").trim();
}
const mainBuilt = await readFile(join(root, "github.com/worker.js"), "utf8");
const assetsBuilt = await readFile(join(root, "githubusercontent.com/worker.js"), "utf8");
for (const [target, built] of [["github.com/worker.js", mainBuilt], ["githubusercontent.com/worker.js", assetsBuilt]]) {
  if (/^\/\/\s*@include\b/m.test(built)) fail(`Unresolved @include in ${target}`);
}
for (const key of sharedConfigKeys) {
  const mainVal = extractConstValue(mainBuilt, key);
  const assetsVal = extractConstValue(assetsBuilt, key);
  if (mainVal === null) fail(`Missing config constant ${key} in github.com/worker.js`);
  else if (assetsVal === null) fail(`Missing config constant ${key} in githubusercontent.com/worker.js`);
  else if (mainVal !== assetsVal) fail(`Config drift for ${key}: main=${mainVal} vs assets=${assetsVal}`);
}
const buildConfig = JSON.parse(await readFile(join(root, "src/build-config.json"), "utf8"));
const manifest = JSON.parse(await readFile(join(root, "workers.manifest.json"), "utf8"));
if (manifest.version !== buildConfig.version || manifest.compatibilityDate !== buildConfig.compatibilityDate) {
  fail("workers.manifest.json does not match src/build-config.json");
}
for (const [tomlFile, expectedMain] of [
  ["wrangler.main.toml", "github.com/worker.js"],
  ["wrangler.assets.toml", "githubusercontent.com/worker.js"],
]) {
  const toml = await readFile(join(root, tomlFile), "utf8");
  const compat = toml.match(/^compatibility_date\s*=\s*"([^"]+)"/m)?.[1];
  const entry = toml.match(/^main\s*=\s*"([^"]+)"/m)?.[1];
  if (compat !== manifest.compatibilityDate) fail(`${tomlFile} compatibility_date (${compat}) != manifest (${manifest.compatibilityDate})`);
  if (entry !== expectedMain) fail(`${tomlFile} main (${entry}) != ${expectedMain}`);
}

// 5. Verify observability parity: every emitted error reason in src/ is tracked in scripts/analyze-logs.mjs.
const analyzeSrc = await readFile(join(root, "scripts/analyze-logs.mjs"), "utf8");
const reasonsLine = analyzeSrc.match(/^const reasons = new Set\(\[([^\]]+)\]\);/m)?.[1] || "";
const trackedReasons = new Set([...reasonsLine.matchAll(/"([a-z-]+)"/g)].map((m) => m[1]));
for (const reason of emittedReasons) {
  if (!trackedReasons.has(reason)) fail(`Error reason "${reason}" emitted in src/ is missing from scripts/analyze-logs.mjs`);
}

// 6. Verify site/ integrity, security headers, and local markdown links in root docs.
const siteHtml = await readFile(join(root, "site/index.html"), "utf8");
for (const match of siteHtml.matchAll(/(?:href|src)="([^"?#]+)(?:\?[^"]*)?"/g)) {
  const ref = match[1];
  if (/^(?:https?:|mailto:|#|\.\/)/.test(ref)) continue;
  try { await access(join(root, "site", ref)); } catch { fail(`Missing site asset referenced by site/index.html: ${ref}`); }
}
const siteHeaders = await readFile(join(root, "site/_headers"), "utf8");
for (const required of ["X-Content-Type-Options: nosniff", "Referrer-Policy:", "X-Frame-Options:", "Content-Security-Policy:"]) {
  if (!siteHeaders.includes(required)) fail(`site/_headers missing required security header: ${required}`);
}
for (const doc of ["README.md"]) {
  const text = await readFile(join(root, doc), "utf8");
  for (const match of text.matchAll(/\[[^\]]+\]\(([^)#\s]+)(?:#[^)\s]*)?\)/g)) {
    const target = match[1];
    if (/^(?:https?:|mailto:)/i.test(target)) continue;
    try { await access(join(root, target)); } catch { fail(`Broken relative link in ${doc}: ${target}`); }
  }
}

if (errors.length) {
  for (const message of errors) console.error("FAIL:", message);
  process.exitCode = 1;
} else {
  console.log("PASS lint: syntax, hygiene, layer boundaries, config/Wrangler parity, observability, manifest, and site security checks.");
}
