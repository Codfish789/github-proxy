# 6GitHub — Cloudflare Workers GitHub 反向代理

[![License: MITNC-1.0](https://img.shields.io/badge/License-MITNC--1.0-red.svg)](https://github.com/the-shop/mitnc)

基于两个 Cloudflare Workers 构建的 GitHub 公开内容反向代理服务，用于加速浏览公开仓库、加载页面资源与下载文件。

---

## 工作原理

### 1. 双 Worker 分工与域名映射

项目包含两个独立部署的单文件 Worker（由 `src/` 源码与 `src/shared/` 共享模块通过 `npm run build` 构建生成）：

- `github.com/worker.js`（主站 Worker）：代理 `github.com`、`*.github.com` 及 `githubassets.com` 静态资产域。
- `githubusercontent.com/worker.js`（资源 Worker）：代理 `githubusercontent.com` 及其子域（`raw`、`avatars`、`camo`、`release-assets` 等）。

| 镜像域名 | 对应 GitHub 源站 |
|---|---|
| `6github.com` | `github.com` |
| `<SUBDOMAIN>.6github.com` | `<SUBDOMAIN>.github.com` |
| `ghassets.6github.com` | `githubassets.com` |
| `<PREFIX>-ghassets.6github.com` | `<PREFIX>.githubassets.com` |
| `6githubusercontent.com` | `githubusercontent.com` |
| `<SUBDOMAIN>.6githubusercontent.com` | `<SUBDOMAIN>.githubusercontent.com` |

所有回源请求强制使用 HTTPS，并保留原始路径与查询参数（签名参数不解码、不重编码）。

### 2. 请求处理流水线

请求进入 Worker 后依次经过以下阶段：

1. **Host 与协议校验**：校验合法的 DNS 主机名与允许的镜像域，不合法返回 `403`；明文 `http://` 请求直接返回 `301`/`308` 跳转至 `https://`。
2. **公开内容安全门禁**：回源前拦截 `Authorization` / Token 请求头、凭据查询参数、登录会话 Cookie 以及归一化后的认证与账号管理路径（如 `/session`、`/oauth`、`/settings`、`/sudo` 等），返回 `403`；访问 `/`、`/login`、`/signup`、`/copilot` 或 `user-images.githubusercontent.com` 时 `302` 跳转至帮助页；`/robots.txt` 本地直接返回 `Disallow: /`。
3. **完整 URL 规范化**：主站根域支持在路径后拼接完整 GitHub / GitHubusercontent URL，返回 `302` 跳转至对应镜像域（仅白名单源域，防止开放重定向）。
4. **回源与容错**：
   - 将 `Host`、`Origin`、`Referer` 映射回源站域名，并剥离不可信的代理转发头。
   - 等待响应头超时上限为 `15s`（收到响应头即清除定时器，不限制大文件下载时长）；仅 `GET`/`HEAD` 遇网络异常或 `502`/`503`/`504`/`520`/`525` 且在 `2s` 窗口内（非限流/挑战响应）自动重试一次。
   - 对 `raw`、`avatars`/`avatars0-3`、`camo` 的匿名 `GET` 请求启用 Cloudflare 边缘缓存（遵循源站 `Cache-Control`）。
   - Release 过期签名触发源站 `618` 时转换为 `410` 提示；其余非法上游状态码统一转为 `502`；WebSocket `101` 原样透传。

### 3. 流式响应改写与浏览器兼容

- **主站 Worker**：
  - 重写 `Location` 重定向头（并将镜像目标升级为 HTTPS）与匿名 `Set-Cookie` 的 `Domain`（丢弃凭据 Cookie 与非法域）。
  - 修补 CSP 与 CORS 响应头，保留原始哈希/nonce 与继承语义，补充等价镜像来源。
  - **HTML**：使用 Cloudflare 原生 `HTMLRewriter` 保护 `<script>`、`<style>`、注释和 CSP `<meta>`，保持内联脚本字节不变以免破坏 CSP 哈希；校验原 CSP 授权后改写 `importmap` 并签发每次响应独立的随机 `nonce`；其余文本通过单遍流式扫描器逐块替换域名与 `camo`/`avatars` 同源图片路径，不缓冲整页。
  - **JSON / JS / 普通文本**：JSON 通过有限深度流式状态机仅改写 URL 字符串主机（保护 `content`/`rawLines` 等源码字段，并针对 `richText` 已渲染 Markdown 改写链接与图片属性）；JS 按字符串引号与转义状态扫描。
  - **透传保护**：附件下载（`Content-Disposition: attachment`）、二进制、`206`/`Content-Range` 分段、SSE、非 UTF-8 文本以及 `githubassets` 静态资源（保持 SRI 校验字节一致）均流式透传不改正文。
  - **本地适配接口**：
    - `/_proxy/image/<host>/<path>`：同源图片代理（仅允许 `camo`/`avatars*`/`raw` 公共主机，剥离 Cookie，SVG 强制 CSP `sandbox`）。
    - `/_proxy/guest-navigation`：匿名访客顶栏公开模式数据接口。
    - `/_proxy/telemetry`：本地接收统计 POST 并直接返回 `204`，不向 GitHub 上报。
    - 对缺少内嵌源码的 GitHub 内部 `.css.map` 返回合法空映射，避免浏览器 DevTools 产生大量 404。
- **资源 Worker**：默认流式透传正文（保留 gzip/br 压缩与校验器），仅改写 `Location`、匿名 Cookie 域，并保留上游 CSP（补充镜像来源，避免直接打开 SVG 时丢失沙箱保护）。

---

## 使用方法

> 本服务仅用于公开代码浏览与静态资源下载，请勿登录、注册或提交账号密码、Token 等任何敏感信息。

### 方式一：在域名前添加 `6`

```text
https://github.com/<owner>/<repo>
→ https://6github.com/<owner>/<repo>

https://raw.githubusercontent.com/<owner>/<repo>/<branch>/<file>
→ https://raw.6githubusercontent.com/<owner>/<repo>/<branch>/<file>
```

子域保持原前缀不变：

```text
https://api.github.com/repos/<owner>/<repo>
→ https://api.6github.com/repos/<owner>/<repo>

https://avatars.githubusercontent.com/u/1
→ https://avatars.6githubusercontent.com/u/1
```

### 方式二：直接拼接完整链接

将完整的 `github.com` 或 `githubusercontent.com` 链接拼在主域名后，服务端会自动 `302` 跳转到对应的镜像地址（保留路径与查询参数）：

```text
https://6github.com/https://github.com/Codfish789/github-proxy
→ 302 https://6github.com/Codfish789/github-proxy

https://6github.com/https://raw.githubusercontent.com/<owner>/<repo>/<branch>/<file>
→ 302 https://raw.6githubusercontent.com/<owner>/<repo>/<branch>/<file>
```

---

## 部署方法

### 准备工作

- 一个已接入 Cloudflare 的域名（建议准备主站与资源站两个域名）
- 一个 Cloudflare 账户
- 本地构建环境：Node.js 22+（推荐 Node.js 24）

### 1. 修改配置并构建

编辑 [src/shared/config.js](src/shared/config.js) 中的镜像域名与帮助页地址（如直接使用默认域名可跳过）：

```js
const MIRROR_MAIN_DOMAIN = "6github.com";
const MIRROR_MAIN_SUFFIX = ".6github.com";
const MIRROR_ASSET_DOMAIN = "6githubusercontent.com";
const HELP_PAGE_URL = "https://help.6github.com/";
```

如需调整各 Worker 独立特性开关，可修改 [src/main.worker.js](src/main.worker.js) 与 [src/assets.worker.js](src/assets.worker.js) 顶部配置区。

安装依赖、构建单文件产物并执行校验：

```bash
npm ci
npm run build
npm run check
```

构建产物输出在 [github.com/worker.js](github.com/worker.js) 和 [githubusercontent.com/worker.js](githubusercontent.com/worker.js)（请勿直接上传 `src/` 中的 `@include` 源码模板）。

### 2. 部署两个 Workers

#### 方式 A：使用 Wrangler CLI 部署（推荐）

1. 编辑 [wrangler.main.toml](wrangler.main.toml) 与 [wrangler.assets.toml](wrangler.assets.toml)，取消 `routes` 注释并填入你的实际域名和 `zone_name`。
2. 登录并部署：

```bash
npx wrangler login
npx wrangler deploy --config wrangler.main.toml
npx wrangler deploy --config wrangler.assets.toml
```

#### 方式 B：Cloudflare 控制台手动部署

1. 在 Cloudflare Dashboard → **Workers & Pages** 创建两个 Worker（例如 `github-proxy-main` 与 `github-proxy-assets`）。
2. 分别将 [github.com/worker.js](github.com/worker.js) 和 [githubusercontent.com/worker.js](githubusercontent.com/worker.js) 的完整内容粘贴并部署。
3. 在两个 Worker 的 **Settings → Runtime → Compatibility date** 均设置为 `2026-07-01`（与 [workers.manifest.json](workers.manifest.json) 一致）。
4. 在 **Settings → Domains & Routes** 分别为两个 Worker 绑定路由：

```text
# 主站 Worker
yourdomain.com/*
*.yourdomain.com/*

# 资源 Worker
yourassets.com/*
*.yourassets.com/*
```

### 3. 配置 DNS 与帮助页

1. **DNS 记录**：在 Cloudflare DNS 中为两个域名的根域（`@`）和泛解析（`*`）添加开启代理（橙色云朵）的记录（如 `AAAA 100::` 或指向你的优选入口）。
2. **静态帮助页（可选）**：将 `site/` 目录直接部署到 **Cloudflare Pages**（无需构建命令，输出目录为 `site`），并绑定自定义域名 `help.yourdomain.com`，使其优先于 `*.yourdomain.com/*` 路由。

### 4. 运行时环境变量（可选）

部署后可在 Cloudflare Worker 的 **Settings → Variables**（或 `wrangler.*.toml` 的 `[vars]`）中直接配置以下变量实现免重新构建热切换：

| 变量名 | 默认值 | 说明 |
|---|---|---|
| `ENFORCE_HTTPS` | `true` | 明文 HTTP 跳转至 HTTPS |
| `SERVE_LOCAL_ROBOTS_TXT` | `true` | 本地返回禁止抓取的 `/robots.txt` 并附加 `X-Robots-Tag` |
| `CACHE_PUBLIC_ASSETS` | `true` | 对 `raw` / `avatars*` / `camo` 匿名 GET 启用边缘缓存 |
| `DISABLE_UPSTREAM_TELEMETRY` | `true` | 统计上报在 `/_proxy/telemetry` 本地返回 `204` |
| `ENABLE_GUEST_NAVIGATION` | `true` | 启用访客匿名导航本地接口 |
| `ENABLE_SAME_ORIGIN_IMAGES` | `true` | 启用主站同源图片代理 `/_proxy/image/` |
| `FIX_INCOMPLETE_CSS_SOURCEMAPS` | `true` | 修复不完整 GitHub `.css.map` 避免源码 404 |
| `REWRITE_ASSET_LINKS_IN_BODY` | `false` | 资源 Worker 是否流式改写文本正文中的资源域名 |
| `UPSTREAM_HEADER_TIMEOUT_MS` | `15000` | 回源等待响应头超时时间（毫秒，范围 `1000–60000`） |
| `UPSTREAM_RETRY_WINDOW_MS` | `2000` | 首次快速失败后允许重试的时间窗口（毫秒，范围 `0–10000`） |
| `UPSTREAM_RETRY_DELAY_MS` | `150` | 重试前等待时间（毫秒，范围 `0–2000`） |
| `UPSTREAM_METRICS_SAMPLE_RATE` | `0.01` | 正常请求回源指标抽样比例（`0` 关闭，`1` 全量） |

### 5. 上线验证

部署完成后，可通过响应头 `X-Proxy-Version` 核对实际生效的构建版本（与 [workers.manifest.json](workers.manifest.json) 一致），并检查：

- 访问 `http://<主域>/...` 返回 `301` 跳转至 `https://`；
- 访问 `https://<主域>/robots.txt` 返回 `200`；
- 公开仓库首页、代码目录、Raw 文件与图片均正常加载；若此前缓存过旧 `.css.map`，在 Cloudflare 控制台清理缓存后刷新即可。

---

## 许可证

本项目采用 [MIT + NO CLAUDE License (MITNC-1.0)](https://github.com/the-shop/mitnc)（`LicenseRef-MITNC-1.0`），完整条款见 [LICENSE](LICENSE)。
