# local-bili-dl · 本地 B 站视频下载器

> **新手上手**：先看 [QUICKSTART.md](QUICKSTART.md)（装好 Node.js 18+ 和 FFmpeg，双击 `start.bat`，浏览器内扫码登录即可使用）。

零第三方依赖、零构建步骤的本地 B 站视频下载工作台。后端完全基于 **Node.js 18+ 原生模块** 实现 WBI 签名、DASH 音视频流式下载、弹幕与字幕获取、浏览器内扫码登录及本地会话管理；混流与验片直接调用本机原生 **FFmpeg / ffprobe**；前端为纯原生 HTML/CSS/JS 暗色工程工作台，零外部 CDN 与字体请求，仅监听本机 `127.0.0.1:3460`。

## 核心特性

- **零依赖开箱即用**：无需 `npm install`，无需 WSL2，无需额外安装第三方下载器；只要本机有 Node.js 18+ 与 FFmpeg 即可直接运行。
- **网页内原生扫码登录**：内置零依赖 SVG 二维码生成器（`public/qr.js`），在浏览器内即可完成 B 站扫码登录、状态轮询、切换账号与退出登录。登录凭据仅保存在本地 `bili-session.json`（权限 `0600`），接口永不向前端回传 Cookie。
- **WBI 签名与 DASH 智能选流**：支持 `BV` 号、视频页链接及 `b23.tv` 短链解析；支持 7 档画质预设（默认最高 / 4K / 1080P60 / 1080P 高码率 / 1080P / 720P / 480P），编码按 `HEVC → AV1 → AVC` 优先，音频优先选择 Hi-Res 无损 / 杜比 / 最高码率，并带备用线路自动回退。
- **本机 FFmpeg 无损混流 + ffprobe 自动验片**：使用 `-c copy -movflags +faststart` 无损封装 MP4，落盘后自动通过 `ffprobe` 校验音画双流、分辨率、编码、时长与码率。
- **有序归档与防覆盖**：自动归档至 `downloads/videos/`、`downloads/danmaku/`（XML）、`downloads/subtitles/`（SRT）；多 P 视频按独立子目录存放；遇到重名时自动为视频及配套弹幕、字幕同步追加 ` (1)` 编号，绝不覆盖已有文件。
- **实时任务队列与可取消控制**：任务串行执行，通过 SSE（Server-Sent Events）实时推送下载进度与 FFmpeg 日志，支持随时通过 `AbortController` 与进程树终止取消任务。

## 目录结构

```text
local-bili-dl/
├─ core/
│  ├─ bili_api.js        # 纯 Node.js B 站接口：扫码登录、会话管理、WBI 签名、DASH 选流、弹幕与字幕
│  └─ bili.js            # 核心任务引擎：流式下载、FFmpeg 无损混流、ffprobe 验片、归档与路径安全校验
├─ public/
│  ├─ index.html         # 暗色工程工作台页面（零外部资源）
│  ├─ styles.css         # 暗色界面与扫码弹窗样式
│  ├─ qr.js              # 零依赖原生 SVG 二维码编码器（Byte 模式）
│  └─ app.js             # 任务队列、SSE 实时终端、ffprobe 检视面板与扫码登录交互
├─ downloads/            # 下载输出根目录（已忽略）
│  ├─ videos/            # .mp4 视频文件
│  ├─ danmaku/           # .xml 弹幕文件
│  └─ subtitles/         # .srt 字幕文件
├─ logs/                 # server.log / server.pid（运行时生成，已忽略）
├─ server.js             # 本地 HTTP + SSE 服务（固定监听 127.0.0.1:3460）
├─ cli.js                # 命令行入口（stdout 输出结构化 JSON）
├─ start.bat             # Windows 启动脚本（健康检查 + 就绪后自动打开浏览器）
├─ start.vbs             # Windows 无黑框启动脚本
├─ stop.bat              # Windows 精准停止脚本
├─ QUICKSTART.md         # 极简上手说明
├─ README.md
└─ .gitignore
```

## 运行要求

- **Node.js**：`>= 18.0.0`（使用全局 `fetch`、`AbortController`、`stream/promises`、`crypto`、`zlib` 等原生模块）
- **FFmpeg / ffprobe**：推荐 `>= 5.0.0`（优先查找项目内 `tools/`、`tools/bin/`，其次查找系统 `PATH`）
- **操作系统**：Windows（完整支持 `start.bat` / `start.vbs` / `stop.bat` 与资源管理器定位）；macOS / Linux 同样可直接运行 `node server.js` 或 `node cli.js`

## 启动与命令行用法

### 启动网页工作台

- Windows：双击 `start.bat` 或 `start.vbs`，浏览器访问 `http://127.0.0.1:3460`
- 任意平台：`node server.js`
- 停止服务：Windows 运行 `stop.bat`，或在终端按 `Ctrl + C`

### CLI 命令

`cli.js` 的标准输出固定为 JSON，适合脚本调用或环境自检：

```bash
# 检查 Node.js / FFmpeg / ffprobe / 登录状态
node cli.js env

# 校验链接或 BV 号
node cli.js validate BV1xxxxxxxxx

# 下载单个视频（可选 --all-pages / --danmaku / --subtitle / --verbose）
node cli.js download BV1xxxxxxxxx --danmaku --subtitle --verbose
```

## HTTP API 契约

服务仅绑定 `127.0.0.1:3460`，并强制校验 `Host` 与 `Origin` 必须为本机环回地址。

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/health` | 健康检查，返回服务名、PID、端口 |
| `GET /api/env` | 返回 Node.js、FFmpeg、ffprobe 版本路径、当前保存目录及脱敏后的登录状态（`loggedIn`） |
| `GET /api/settings` | 查询当前下载保存目录与自定义 FFmpeg 路径设置 |
| `POST /api/settings/download-dir` | 保存自定义下载目录（传空字符串恢复默认 `downloads/`，写入本地 `bili-settings.json`） |
| `POST /api/settings/pick-dir` | 调用系统现代资源管理器文件夹选择弹窗（Windows / macOS） |
| `POST /api/settings/ffmpeg-path` | 保存自定义 FFmpeg 路径（支持 `ffmpeg.exe` 或所在目录，传空恢复自动检测） |
| `POST /api/settings/pick-ffmpeg` | 调用系统文件选择弹窗选取 `ffmpeg` 可执行文件（Windows / macOS） |
| `POST /api/auth/qrcode` | 申请 B 站网页登录二维码，返回 `{ url, qrcodeKey }` |
| `GET /api/auth/qrcode/poll?qrcodeKey=...` | 轮询扫码状态（`waiting` / `scanned` / `expired` / `confirmed`），成功后写入 `bili-session.json`，不回传 Cookie |
| `POST /api/auth/logout` | 退出登录并删除本地 `bili-session.json` |
| `GET /api/jobs` | 获取任务列表 |
| `POST /api/jobs` | 创建下载任务（参数：`input`, `quality`, `allPages`, `danmaku`, `subtitle`） |
| `POST /api/jobs/:id/cancel` | 取消排队中或运行中的任务 |
| `GET /api/jobs/:id/events` | SSE 实时事件流（`status` / `log` / `probe` / `done`，支持 `Last-Event-ID` 断点续传） |
| `POST /api/open-folder` | 在本机文件管理器中定位并打开 `downloads/` 内的产物（含路径越界校验） |

## 架构变更说明

本项目已从早期的 WSL2 + BBDownNext 桥接方案重构为纯 Node.js 原生架构：

- 移除了 `core/wsl_bridge.py`、`BBDown.config.example` 及旧版 `docs/bbdownnext-2.3.3-help.txt`。
- 不再依赖 WSL2、Python、.NET 或 BBDown 可执行文件，避免 Windows Smart App Control 拦截外部未签名可执行文件的问题。
- 所有画质偏好、扫码登录、弹幕与字幕下载均直接在网页工作台与纯 Node.js 后端完成。

## 安全与合规

- **仅限本机访问**：固定监听 `127.0.0.1:3460`，拒绝非环回 `Host` / `Origin` 请求。
- **凭据隔离**：登录 Cookie 仅存储在本地 `bili-session.json`（权限 `0600`，已在 `.gitignore` 中排除），绝不输出到日志或前端响应中。
- **路径安全**：打开文件夹接口严格校验目标路径及其 `realpath` 必须位于 `downloads/` 目录之内。
- 本工具仅用于个人合法备份与学习研究，请尊重内容创作者版权并遵守平台服务协议。
