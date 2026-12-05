// ================== 共享配置区（主站与资源 Worker 单一事实来源） ==================
// 修改此处后运行 `npm run build` 即可同步更新两个独立可部署的 Worker 产物。

// 源站（被反代的站点）
const ORIGIN_SCHEME = "https:";                    // 源站协议
const ORIGIN_MAIN_DOMAIN = "github.com";           // 源站主域名
const ORIGIN_MAIN_SUFFIX = ".github.com";          // 源站子域名后缀

// 镜像站（你自己的域名）
const MIRROR_MAIN_DOMAIN = "6github.com";          // 镜像主域名
const MIRROR_MAIN_SUFFIX = ".6github.com";         // 镜像子域名后缀

// 静态资源域名覆写（如 raw / avatars 等）
const ORIGIN_ASSET_DOMAIN = "githubusercontent.com";
const MIRROR_ASSET_DOMAIN = "6githubusercontent.com";

// GitHub 静态资产域（githubassets.com 及其子域，如 github.githubassets.com）
const ORIGIN_GH_ASSETS_DOMAIN = "githubassets.com";
const MIRROR_GH_ASSETS_TAG = "ghassets";

// 分析/统计域名（如 collector.github.com）
const ORIGIN_COLLECTOR_DOMAIN = `collector.${ORIGIN_MAIN_DOMAIN}`;
const MIRROR_COLLECTOR_DOMAIN = `collector.${MIRROR_MAIN_DOMAIN}`;

// 同源图片代理路径（主站启用，资源站透传）
const IMAGE_PROXY_PATH = "/_proxy/image/";

// 当目标源站命中禁止列表时跳 HELP（不包含 raw.githubusercontent.com，避免破坏 Raw 加速）
const BLOCKED_ORIGIN_HOSTS = [
  "user-images.githubusercontent.com",
];

// 由于直接反代会导致误报钓鱼，在这些片段出现时跳 HELP
const BLOCKED_PATH_KEYWORDS = ["/login", "/signup", "/copilot"];

// HELP 页面 URL
const HELP_PAGE_URL = "https://help.6github.com/";
const HELP_PAGE_HOST = new URL(HELP_PAGE_URL).hostname;

// 明文 HTTP 请求跳转到 HTTPS，防止页面、下载和 Cookie 在传输中被篡改或窃听。
const ENFORCE_HTTPS = true;

// 本地响应 /robots.txt（禁止搜索引擎抓取镜像）并为代理 HTML 附带 X-Robots-Tag: noindex, nofollow，
// 消除 marketplace-screenshots 等源站 /robots.txt 的 618→502 报错并降低爬虫引发的 503/429 限流。
const SERVE_LOCAL_ROBOTS_TXT = true;

// 公开 Raw、头像与 camo 图片按源站 Cache-Control 使用 Cloudflare 边缘缓存（默认只缓存部分扩展名）。
// 凭据请求在此之前已被拒绝；带 Cookie 或非 GET 请求不受影响。false 恢复默认缓存规则。
const CACHE_PUBLIC_ASSETS = true;
const PUBLIC_CACHE_LABELS = ["raw", "avatars", "avatars0", "avatars1", "avatars2", "avatars3", "camo"];

// 仅限制等待响应头的时间，不限制文件下载时长。
const UPSTREAM_HEADER_TIMEOUT_MS = 15000;
const UPSTREAM_RETRY_WINDOW_MS = 2000;
const UPSTREAM_RETRY_DELAY_MS = 150;
// 正常请求仅抽样记录回源响应头阶段的指标；0 关闭，1 全量。
const UPSTREAM_METRICS_SAMPLE_RATE = 0.01;

function parseEnvBoolean(value, fallback) {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  return fallback;
}

function parseEnvNumber(value, fallback, min, max) {
  if (value === undefined || value === null || value === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

// 允许通过 Cloudflare Worker env 绑定在不重新构建的情况下热切换开关与调优参数；
// 缺省或非法值自动回退到编译期默认常量，不影响零配置部署。
function resolveRuntimeConfig(env, defaults) {
  if (!env || typeof env !== "object") return defaults;
  return {
    enforceHttps: parseEnvBoolean(env.ENFORCE_HTTPS, defaults.enforceHttps),
    serveLocalRobotsTxt: parseEnvBoolean(env.SERVE_LOCAL_ROBOTS_TXT, defaults.serveLocalRobotsTxt),
    cachePublicAssets: parseEnvBoolean(env.CACHE_PUBLIC_ASSETS, defaults.cachePublicAssets),
    upstreamHeaderTimeoutMs: parseEnvNumber(env.UPSTREAM_HEADER_TIMEOUT_MS, defaults.upstreamHeaderTimeoutMs, 1000, 60000),
    upstreamRetryWindowMs: parseEnvNumber(env.UPSTREAM_RETRY_WINDOW_MS, defaults.upstreamRetryWindowMs, 0, 10000),
    upstreamRetryDelayMs: parseEnvNumber(env.UPSTREAM_RETRY_DELAY_MS, defaults.upstreamRetryDelayMs, 0, 2000),
    upstreamMetricsSampleRate: parseEnvNumber(env.UPSTREAM_METRICS_SAMPLE_RATE, defaults.upstreamMetricsSampleRate, 0, 1),
    disableUpstreamTelemetry: parseEnvBoolean(env.DISABLE_UPSTREAM_TELEMETRY, defaults.disableUpstreamTelemetry),
    enableGuestNavigation: parseEnvBoolean(env.ENABLE_GUEST_NAVIGATION, defaults.enableGuestNavigation),
    enableSameOriginImages: parseEnvBoolean(env.ENABLE_SAME_ORIGIN_IMAGES, defaults.enableSameOriginImages),
    fixIncompleteCssSourcemaps: parseEnvBoolean(env.FIX_INCOMPLETE_CSS_SOURCEMAPS, defaults.fixIncompleteCssSourcemaps),
    rewriteAssetLinksInBody: parseEnvBoolean(env.REWRITE_ASSET_LINKS_IN_BODY, defaults.rewriteAssetLinksInBody),
  };
}
