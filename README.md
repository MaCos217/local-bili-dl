# 本地 B站视频下载器（WSL2 执行层 · 毛胚可用版）

> **给朋友的上手说明**：先看 [QUICKSTART.md](QUICKSTART.md)（复制配置、环境依赖、登录与启动）。

零构建依赖的本地网页应用：Windows 上运行 Node.js 内置模块 + 原生 HTML/CSS/JS 的网页壳子，固定监听 `127.0.0.1:3460`；真正的 **BBDownNext + FFmpeg** 下载、混流在 **WSL2 Ubuntu** 中执行，结束后再把产物安全迁回 Windows 的 `downloads/`，并用 Windows 本机 `ffprobe` 验片。

> **当前状态（2026-12-29）**
> - WSL2 执行层迁移完成：`runtime: "wsl2"`，Ubuntu 26.04.1 LTS（WSL2，默认发行版 `Ubuntu`）。
> - Ubuntu 内 FFmpeg/ffprobe 8.0.1-3ubuntu2，BBDownNext v2.3.3（官方 `BBDown-linux-x64` 独立单文件，`$HOME/.local/bin/BBDown`）；真实 `--version`、`--help`、`login --help` 均已运行。
> - 网页壳子、现有 HTTP API / SSE 契约、CLI JSON 输出与 `start.bat` / `start.vbs` / `stop.bat` 保持可用。
> - 归档规则已升级：`videos/` 只放视频，`danmaku/` 放 `.xml` 与弹幕 `.ass`，`subtitles/` 放 `.srt` 与字幕 `.ass`；同一视频重名时，视频、弹幕、字幕同步获得 ` (n)` 编号，绝不覆盖已有文件。
> - **登录状态**：WSL 内 `BBDown.data` 已存在，`loggedIn: true`（仅检查存在性，未读取内容）。工作区 `downloads/` 里已有既有真实下载产物；本轮归档改造没有删除、移动或覆盖它们。
> - Windows 上的 Smart App Control **没有关闭也没有修改**；Windows 侧的 .NET SDK 10.0.405、11.0.101 与 Windows 版 BBDownNext 2.3.3 均保留，未卸载。Windows 版 BBDown 仍会被 SAC 拦截，本项目不再使用它。
>
> 真实 `--help` / `login --help` 的完整原始记录见 [`docs/bbdownnext-2.3.3-help.txt`](docs/bbdownnext-2.3.3-help.txt)。

## 目录结构

```text
local-bili-dl/
├─ core/
│  ├─ bili.js               # Windows 侧核心：校验、WSL 桥接、快照、ffprobe、任务状态
│  └─ wsl_bridge.py         # WSL2 内辅助：inspect / run / cancel / harvest / cleanup
├─ docs/
│  └─ bbdownnext-2.3.3-help.txt  # 真实 --version / --help / login --help 输出
├─ public/
│  └─ index.html            # 毛胚单页界面（内联 CSS/JS，零外部资源）
├─ downloads/               # 下载输出根目录（运行时内容，已忽略）
│  ├─ videos/               # 只存 .mp4，按合集/多 P 保留子目录
│  ├─ danmaku/              # 弹幕：.xml + 弹幕 .ass
│  └─ subtitles/            # 字幕：.srt +（INTL 源）字幕 .ass
├─ logs/                    # server.log / server.pid（运行时文件，已忽略）
├─ server.js                # HTTP + SSE 服务，固定 127.0.0.1:3460
├─ cli.js                   # 命令行入口，stdout 只输出结构化 JSON
├─ BBDown.config            # 本机画质/编码/内容配置（已加入 .gitignore）
├─ BBDown.config.example    # 无个人信息的配置示例（复制为 BBDown.config 后启动）
├─ QUICKSTART.md            # 给朋友的简明上手说明
├─ start.bat                # 健康检查、启动、就绪后开浏览器
├─ start.vbs                # 无黑框启动，就绪后开浏览器
├─ stop.bat                 # 核对 PID 身份后精准结束本项目进程树
├─ README.md
└─ .gitignore
```

## 实测环境

| 组件 | 实测结果 |
| --- | --- |
| Windows 宿主 | Windows 10 Home China 26H2，build `26300.10253`；Smart App Control 保持强制模式，未修改 |
| WSL | `WSL 3.0.5.0`，内核 `6.18.58.1-1`；默认发行版 `Ubuntu`，`wsl -l -v` 显示 `VERSION 2` |
| WSL 发行版 | Ubuntu 26.04.1 LTS（`resolute`），x86_64，默认 Linux 用户 `<Linux 用户>` |
| WSL 内 Python | `3.14.4`（`/usr/bin/python3`，桥接脚本只用标准库） |
| WSL 内 FFmpeg / ffprobe | `8.0.1-3ubuntu2`（≥ 5.0，满足杜比视界混流要求） |
| WSL 内 BBDownNext | `$HOME/.local/bin/BBDown`；`BBDown Next v2.3.3`，build `2.3.3+c1dfec8b43ca834b68d7e7c50f37af1ceb40d495` |
| Windows 侧 Node.js | `v26.13.1` |
| Windows 侧 ffprobe | `9.0.2-full_build-www.gyan.dev`；仅用于最终落盘文件验片 |
| Windows 侧 FFmpeg | `9.0.2-full_build-www.gyan.dev` 已安装但当前下载路径不使用（混流优先用 WSL 内 Linux FFmpeg） |
| Windows 保留项 | .NET SDK `10.0.405`、`11.0.101`；dotnet tool `bbdownnext 2.3.3`；Windows 版 BBDownNext 仍被 SAC 拦截，未卸载 |
| 登录凭据 | WSL 内 `BBDown.data` 存在；`loggedIn: true`（只检查存在性，未读取内容） |

WSL2 是下载执行层的硬要求。当前默认自动探测 WSL 的默认发行版；如果以后装了多个发行版，可在启动服务前用环境变量覆盖：

```bat
set "BILI_WSL_DISTRO=Ubuntu-24.04"
node server.js
```

`BILI_WSL_BBDOWN_PATH` 也支持覆盖 WSL 内的 BBDown 可执行路径（WSL 路径，主要供测试/多安装并存时使用）。这两个变量由 Windows 侧 Node 读取并作为参数传给 WSL，不经过 shell 拼接。

WSL 内不需要 .NET SDK（本次也没有安装）：官方 `BBDown-linux-x64` 是可直接运行的单文件版本。若以后改用 `dotnet tool install -g BBDownNext`，桥接会动态查找 `.dotnet/tools/.store/bbdownnext/` 下的程序集目录，不写死 `2.3.3`。

## 真实 `--help` 核对结果

在 Ubuntu 内以 `LANG=C.UTF-8 LC_ALL=C.UTF-8 NO_COLOR=1` 实测：

```text
$ $HOME/.local/bin/BBDown --version
BBDown Next v2.3.3

2.3.3+c1dfec8b43ca834b68d7e7c50f37af1ceb40d495
```

- `BBDown --help`：退出码 0，共 137 行；`BBDown login --help`：退出码 0，共 20 行。完整输出已保存至 [`docs/bbdownnext-2.3.3-help.txt`](docs/bbdownnext-2.3.3-help.txt)。
- `BBDown login --help` 的可用子命令：`status`、`refresh`；选项：`--tv`、`--app`。`login status` 可显示 WEB/TV/APP 三通道状态，但本项目**不使用它**判断 `loggedIn`，因为 `BBDown.data` 存在性已足够，且 `login status` 可能输出昵称/等级并访问网络；`loggedIn` 始终只是布尔值。
- v2.3.3 真实帮助中的关键选项（均按实际输出核对）：

| 用途 | 真实参数 | 本项目用法 |
| --- | --- | --- |
| 画质优先级 | `-q, --dfn-priority <dfn-priority>` | 配置文件：`--dfn-priority 杜比视界, HDR 真彩, 8K 超高清, 4K 超清, 1080P 高帧率, 1080P 高码率` |
| 视频/音频编码优先级 | `-e, --encoding-priority <encoding-priority>` | 配置文件：`--encoding-priority hevc,av1,avc` |
| 音频音质优先级 | `-aq, --audio-quality <audio-quality>` | 配置文件：`--audio-quality 杜比全景声, 杜比音效, Hi-Res 无损, 192K, 132K, 64K` |
| 下载内容 | `-g, --get <get>`、`-w, --with <with>`、`-W, --without <without>` | 配置文件：`--get av`；每个任务按需追加 `--with d` / `--with sS` |
| 选集 | `-p, --pages <pages>` | 每个任务：`--pages 1`（仅第 1 P）或 `--pages all`（全部选集/分 P） |
| 混流 | `-m, --mux <mkv\|mp4box\|mpeg4\|none>` | 配置文件：`--mux mpeg4` |
| 配置文件 | `-c, --config <config>` | 每个任务：`<项目目录的 WSL 路径>/BBDown.config` |
| 输出目录 | `-cwd, --work-dir <work-dir>` | 每个任务：WSL 原生临时目录 `$HOME/.cache/local-bili-dl/jobs/<jobId>` |
| FFmpeg 路径 | `--ffmpeg-path <ffmpeg-path>` | 每个任务：WSL 内实测的 `/usr/bin/ffmpeg` |
| 帮助/版本 | `-?, -h, --help`、`--version` | 已实测 |

- 真实帮助的 `--dfn-priority` / `--audio-quality` 示例本身就写成 `8K 超高清, 1080P 高码率, HDR 真彩, 杜比视界` 和 `杜比全景声, Hi-Res 无损, 192K`，即**逗号后允许空格**；v2.3.3 的优先级解析还会统一去掉空白。因此配置中逗号后带空格的写法有效。
- 真实帮助显示 `--with` 支持重复出现（“也可重复选项”），所以 `danmaku=true` 时追加一次 `--with d`、`subtitle=true` 时追加一次 `--with sS`，两者同时开启会传两次 `--with`，不是同名冲突。
- 真实帮助中**没有** `--utf8-output`。本项目没有使用该参数；WSL 调用显式设置 `LANG=C.UTF-8 LC_ALL=C.UTF-8 PYTHONIOENCODING=utf-8`，日志按 UTF-8 解码（并保留 GB18030/GBK 回退以兼容 Windows 侧残留输出）。
- **重复参数已移除**：此前 `--get av`、`--mux mpeg4` 同时写在 `BBDown.config` 和命令行里；现在这两项只存在于项目根的单一配置源。命令行只负责动态项：`--config`、`--work-dir`、`--ffmpeg-path`、`--pages`，以及可选的 `--with`。BBDownNext 的 `ConfigParser` 只补充命令行未显式给出的选项，但本项目不再依赖“命令行覆盖配置文件”来处理重复项。
- **实际解析验证**：用项目根 `BBDown.config`（原样从 `/mnt/d/...` 读取）+ `--work-dir /tmp/local-bili-dl-config-probe --ffmpeg-path /usr/bin/ffmpeg --pages 1 --with d --with sS --info-only BV1CQUazqEVY` 执行，退出码 0，日志显示“加载配置文件：<项目目录的 WSL 路径>/BBDown.config”“共计 1 个分 P，已选择：1”“共计 6 条视频流。”“共计 3 条音频流。”，未下载任何文件；探测临时目录已清理。

### `BBDown.config` 完整内容（单份配置源）

```ini
# BBDownNext 2.3.3 default profile for local-bili-dl.
# One option per line; '#' comments and blank lines are ignored.
# Names and comma/space syntax were verified against the real
# BBDown Next v2.3.3 --help output in Ubuntu 26.04 / WSL2.

# Picture quality, highest first: Dolby Vision -> HDR -> 8K -> 4K -> 1080P high frame rate -> 1080P high bitrate.
--dfn-priority 杜比视界, HDR 真彩, 8K 超高清, 4K 超清, 1080P 高帧率, 1080P 高码率

# Video codec order for Arc B390 hardware decode: HEVC -> AV1 -> AVC.
--encoding-priority hevc,av1,avc

# Audio quality order: Dolby Atmos -> Dolby Audio -> Hi-Res lossless -> 192K -> 132K -> 64K.
--audio-quality 杜比全景声, 杜比音效, Hi-Res 无损, 192K, 132K, 64K

# Default content: audio + video only. Per-task --with adds danmaku/subtitle; --get is NOT repeated on the command line.
--get av

# Always merge A/V with FFmpeg into MP4; --mux is NOT repeated on the command line.
--mux mpeg4
```

补充：

- `BBDown.config` 按需求加入 `.gitignore`；默认配置内容保存在本 README，实际运行时修改本地文件即可。
- 画质优先级按要求固定为“杜比视界 → HDR 真彩 → 8K → 4K → 1080P 高帧率 → 1080P 高码率”，不是按 qn 数值排序。
- 音频优先级把 `杜比全景声`、`杜比音效` 放在无损之前；没有对应音轨时自然回落。
- 任务执行时的完整参数（由 `core/bili.js` 构造，经 WSL argv 数组传给 BBDown）：  
  `<归一化输入> --config <WSL项目路径>/BBDown.config --work-dir <WSL任务临时目录> --ffmpeg-path <WSL ffmpeg 路径> --pages <all|1>`，按需追加 `--with d`、`--with sS`。不传 `--get`、`--mux`，也不传任何凭据选项。

### 配置与凭据的实际位置

- **配置**：始终显式传 `--config`，源文件是项目根的 `BBDown.config`，WSL 路径为 `<项目目录的 WSL 路径>/BBDown.config`。BBDownNext v2.3.3 默认会在程序集目录找 `BBDown.config`，但本项目不依赖该默认行为。
- **下载/混流临时目录**：`--work-dir` 指向 WSL 原生 ext4 的 `$HOME/.cache/local-bili-dl/jobs/<jobId>`；任务状态文件在 `$HOME/.cache/local-bili-dl/state/<jobId>.json`，取消标记为 `<jobId>.cancel`。这些都在 WSL 内，不经过 9P 拉流或混流。
- **登录凭据（WSL 内）**：BBDownNext v2.3.3 的 `AppEnv.AppDir` 是程序集所在目录；当前 Linux 独立包在 `$HOME/.local/bin/BBDown`，所以凭据路径为 **`$HOME/.local/bin/BBDown.data`**。当前已存在（`loggedIn: true`；只检查存在性）。
- **动态检测规则**（`core/wsl_bridge.py` 的 `inspect`）：
  1. 选定的 BBDown 路径若位于 `.../.dotnet/tools/` 且存在 `.store/bbdownnext/`，则按“版本目录 → `bbdownnext/<版本>/tools/<tfm>/any/BBDown.dll`”逐层查找，**不写死版本号或 TFM**，取该 `any` 目录作为 `AppDir`；
  2. 否则取所选 BBDown 可执行文件的真实路径所在目录（当前即 `$HOME/.local/bin`）作为 `AppDir`；
  3. 仅用 `os.path.isfile(<AppDir>/BBDown.data)` 得到布尔值；不打开、不解析、不打印、不回传凭据内容。`/api/env` 的 `loggedIn` 与 `credentials.exists` 都是该布尔值。
- 可选的 `BILI_WSL_BBDOWN_PATH` 覆盖（WSL 路径）也会走同一规则。
- `BBDown login status` 可手动辅助检查，但后端不调用；不读取浏览器 Cookie，不自动扫码。

## 启动与停止

要求：Node.js 18+；WSL2 与已初始化的 Ubuntu（默认发行版，或通过 `BILI_WSL_DISTRO` 覆盖）。首次访问 WSL 时系统可能自动启动 Ubuntu，耗时数秒。

- **`start.bat`**（双击或 cmd 运行）：先请求 `http://127.0.0.1:3460/api/health` 并确认响应包含 `local-bili-dl`；已运行则开浏览器；否则最小化 `cmd /c "node server.js >> logs\server.log 2>&1"`，轮询健康接口约 40 秒，就绪后打开浏览器，超时打印日志末尾 40 行并 `pause`。
- **`start.vbs`**（双击，无黑框）：用 `Scripting.FileSystemObject.GetParentFolderName(WScript.ScriptFullName)` 获取目录，先健康检查，必要时 `WScript.Shell.Run "node server.js", 0, False` 隐藏启动，确认健康后才打开浏览器；超时用 `MsgBox` 提示。
- **`stop.bat`**：读取 `logs\server.pid`，核对 PID 是 `node.exe`、命令行包含 `server.js`、且它是 3460 端口监听者，才执行 `taskkill.exe /PID <pid> /T /F` 精确结束进程树并删除 PID。不会用 `taskkill /im node.exe`。
- 日志：`start.bat` 通过 stdout/stderr 重定向写 `logs/server.log`；`start.vbs` 与直接 `node server.js` 由服务自身写日志。端口被占用时日志出现 `EADDRINUSE: ...`，退出码 1，不写 PID。
- 三个脚本均为纯 ASCII + CRLF + 无 BOM，不硬编码中文路径。自动化验收可用 `BILI_NO_BROWSER=1` 抑制自动弹窗（不抑制启动与健康检查，超时也不 `pause`）。
- **注意**：`stop.bat` 按原有约定只处理 Windows 侧 3460 的 Node 进程；如果下载正在运行，请先在页面点“取消”（或 CLI 里 Ctrl+C 一次）让 WSL 进程组与临时目录收尾，再停服，避免强制杀 Node 留下孤儿 WSL 进程。

## 命令行入口

```bat
node cli.js env
node cli.js validate BV1CQUazqEVY
node cli.js download BV1CQUazqEVY
node cli.js download "https://www.bilibili.com/video/BV1CQUazqEVY/" --all-pages --danmaku --subtitle
node cli.js download BV1CQUazqEVY --verbose
```

- `env`：输出环境自检 JSON（与 `/api/env` 同一对象外加 `ok: true`）。
- `validate <input>`：校验链接/BV；合法退出 0，非法退出 2。
- `download ...`：复用 `core/bili.js`（实际执行在 WSL2）；stdout 只输出最终 JSON，`--verbose` 日志走 stderr。
- 退出码：0 成功；1 下载/回迁/验片/清理失败；2 参数或输入非法；130 用户取消（Ctrl+C 一次请求取消进程组，第二次强制退出）。
- 下载结果 JSON 字段与旧版一致：

```json
{
  "ok": true,
  "input": "BV1CQUazqEVY",
  "normalized": "BV1CQUazqEVY",
  "bvid": "BV1CQUazqEVY",
  "options": { "allPages": false, "danmaku": false, "subtitle": false },
  "status": "succeeded",
  "message": "下载完成，共 1 个文件通过验片",
  "error": null,
  "needsLogin": false,
  "loginHint": null,
  "exitCode": 0,
  "signal": null,
  "pid": 12345,
  "startedAt": "2026-12-28T13:00:00.000Z",
  "finishedAt": "2026-12-28T13:00:10.000Z",
  "files": []
}
```

（`pid` 是 Windows 侧 `wsl.exe` 子进程的 PID，仅作内部诊断；实际 BBDown 的 Linux 进程组由 WSL 桥接管理。`files` 元素见下文。）

## HTTP API 契约

基础地址：`http://127.0.0.1:3460`。错误统一格式：

```json
{ "ok": false, "error": { "code": "INVALID_INPUT", "message": "人可读的错误说明" } }
```

成功 POST 返回 `200`。请求体需为 JSON 对象；服务端不强制 `Content-Type`（本机 `Host`/`Origin` 校验仍然生效）。仅监听 `127.0.0.1:3460`，`Host` 必须是 `127.0.0.1:3460` 或 `localhost:3460`；带 `Origin` 时只允许同源 `http://127.0.0.1:3460` 或 `http://localhost:3460`；无 `Origin` 的本地 curl/CLI 放行；不返回 CORS 头。

### `GET /api/health`

```json
{ "ok": true, "service": "local-bili-dl", "pid": 12345, "port": 3460 }
```

### `GET /api/env`

保留全部原有字段，并追加 WSL2 运行信息。典型响应（当前 WSL 登录凭据存在，`loggedIn: true`）：

```json
{
  "ok": true,
  "runtime": "wsl2",
  "wslDistro": "Ubuntu",
  "wslVersion": 2,
  "wslFfmpegVersion": "8.0.1-3ubuntu2",
  "wslBbdownPath": "$HOME/.local/bin/BBDown",
  "wslError": null,
  "bbdown": {
    "installed": true,
    "available": true,
    "name": "BBDownNext",
    "version": "2.3.3",
    "path": "$HOME/.local/bin/BBDown",
    "error": null,
    "source": "wsl2-standalone",
    "isNext": true
  },
  "ffmpeg": {
    "available": true,
    "version": "8.0.1-3ubuntu2",
    "fullVersion": "ffmpeg version 8.0.1-3ubuntu2 Copyright (c) 2000-2025 the FFmpeg developers",
    "path": "/usr/bin/ffmpeg",
    "error": null,
    "meetsMinimum": true,
    "minimumVersion": "5.0.0"
  },
  "ffprobe": {
    "available": true,
    "version": "9.0.2-full",
    "fullVersion": "ffprobe version 9.0.2-full_build-www.gyan.dev Copyright (c) 2007-2026 the FFmpeg developers",
    "path": "<FFmpeg 安装目录>\\ffprobe.exe",
    "error": null
  },
  "config": {
    "exists": true,
    "path": "<项目目录>\\BBDown.config"
  },
  "credentials": {
    "exists": true,
    "path": "$HOME/.local/bin/BBDown.data",
    "dir": "$HOME/.local/bin"
  },
  "loggedIn": true,
  "loginHint": null,
  "warnings": [],
  "node": { "version": "v26.13.1", "execPath": "C:\\...\\node.exe" },
  "generatedAt": "2026-12-28T13:00:00.000Z"
}
```

字段说明：

- `runtime` 固定为 `"wsl2"`；`wslDistro`/`wslVersion` 为实际选中的发行版与版本（被 `BILI_WSL_DISTRO` 覆盖时 `wslVersion` 可能为 `null`，表示未额外探测）；`wslFfmpegVersion` 是 WSL 内实际 FFmpeg 版本；`wslBbdownPath` 是 WSL 内选定的 BBDown 路径；`wslError` 为 WSL 层错误摘要或 `null`。
- `ffmpeg` 现在描述 **WSL 内 Linux FFmpeg**；`ffprobe` 仍是 **Windows 本机** 的探测与验片工具（`path` 以 `.exe` 结尾）。原有字段都保留。
- `bbdown.installed` 是否在 WSL 内找到；`available` 是否成功执行 `--version`；`error` 为清除控制字符后的错误摘要；`source` 为 `wsl2-standalone`、`wsl2-dotnet-tool`（或 `null`）；`isNext` 为布尔或 `null`。
- `loggedIn` **严格为布尔值**，仅表示 WSL 中实际凭据路径 `credentials.path` 是否存在；不读取凭据内容。`credentials.exists` 与之相同。
- `warnings` 汇总 WSL、BBDown、FFmpeg、Windows ffprobe、配置与登录告警；`loginHint` 已登录时为 `null`。
- WSL 层异常时接口仍返回 `200` 和 `ok: true`，但 `wslError`/`warnings` 与相应组件的 `available: false` 会指示问题，任务会在预检阶段失败并给出原因。

### `POST /api/jobs`

请求体（`input` 必填；其余可选布尔默认 `false`；非布尔返回 `400 INVALID_OPTION`）：

```json
{ "input": "BV1CQUazqEVY", "allPages": false, "danmaku": false, "subtitle": false }
```

`input` 仅接受：

- BV 号：`^BV1[1-9A-HJ-NP-Za-km-z]{9}$`；
- `bilibili.com` / `www.bilibili.com` / `m.bilibili.com` 的 `https?://.../video/BV...` 单视频链接（归一化为 `https://www.bilibili.com/video/<BV>`）；
- `https://b23.tv/<4-20 位字母数字>` 短链（归一化为不带查询串的短链，BBDownNext 支持展开）。

包含空白/控制字符、用户名密码、非 80/443 端口、其他域名、仿冒后缀、番剧/空间/直播等非单视频路径、非法 BV 长度都会被拒绝；`input` 必须为字符串，最长 2048 字符。非法输入 `400`：

```json
{ "ok": false, "error": { "code": "INVALID_INPUT", "message": "仅支持 bilibili.com 的视频链接或 b23.tv 短链" } }
```

其他 `400`：`INVALID_JSON`、`INVALID_OPTION`；请求体超过 64 KiB 返回 `413 BODY_TOO_LARGE`。校验通过后入队，成功 `200`：

```json
{
  "ok": true,
  "job": {
    "id": "bbb8b4ad-c329-4a01-aa31-a1770b2090d9",
    "input": "BV1CQUazqEVY",
    "normalized": "BV1CQUazqEVY",
    "bvid": "BV1CQUazqEVY",
    "options": { "allPages": false, "danmaku": false, "subtitle": false },
    "status": "queued",
    "createdAt": "2026-12-28T13:00:00.000Z",
    "startedAt": null,
    "finishedAt": null,
    "updatedAt": "2026-12-28T13:00:00.000Z",
    "cancelRequested": false,
    "exitCode": null,
    "needsLogin": false,
    "loginHint": null,
    "message": "任务已入队",
    "error": null,
    "files": []
  }
}
```

空闲队列会立即启动，所以实际响应里的 `status` 可能已是 `running`。`job` 字段没有增删。

### `GET /api/jobs`

```json
{ "ok": true, "jobs": [ /* 按创建时间从新到旧，最多保留 200 个内存任务 */ ] }
```

任务对象字段：`id`、`input`、`normalized`、`bvid`、`options`、`status`、`createdAt`、`startedAt`、`finishedAt`、`updatedAt`、`cancelRequested`、`exitCode`、`needsLogin`、`loginHint`、`message`、`error`、`files`。`status` 取值 `queued` / `running` / `succeeded` / `failed` / `canceled`；含义与原契约相同。

### `POST /api/jobs/:id/cancel`

- 排队中：立即 `canceled`，返回 `200 { "ok": true, "job": { ... } }`。
- 运行中：接受首次请求并返回 `200 { "ok": true, "job": { ... } }`（此刻可能仍是 `running`、`cancelRequested: true`）；随后 **在 WSL2 内** 对该任务进程组发送 `TERM`，等待最多 3 秒仍未退出则 `KILL`，确认进程组消失并清理临时目录/状态文件，Node 侧确认 `wsl.exe` 子进程退出后才把任务落为 `canceled`。
- 重复取消运行中：幂等 `200`。已终态/正在收尾：`409 NOT_CANCELABLE`；不存在：`404 JOB_NOT_FOUND`。
- 取消请求体可为 `{}`。

### `GET /api/jobs/:id/events`（SSE）

事件名、字段、顺序与旧契约完全一致：

- `status`：`{ jobId, status, message, error, cancelRequested, at }`（`status` 为 `queued`/`running`/`succeeded`/`failed`/`canceled`；接受取消时可能再发一条 `running` + `cancelRequested: true`）。
- `log`：`{ jobId, stream: "stdout"|"stderr", line, at }`。除 BBDown 输出外，回迁/取消/清理等 Windows 侧提示以 `[local-bili-dl] ...` 前缀行出现在 `stdout` 或 `stderr` 的 log 事件中；仍是标准 `log` 事件。
- `probe`：`{ jobId, files: [...], at }`，每个任务结束（含取消）都发一次。
- `done`：`{ jobId, status, exitCode, needsLogin, loginHint, message, error, files, finishedAt, at }`，随后服务端结束流；客户端收到 `done` 后应关闭 EventSource。

终态顺序固定：`status(终态)` → `probe` → `done`。SSE 支持 `Last-Event-ID` 请求头或 `?lastEventId=<n>` 补发，`id` 每任务从 1 自增；每任务最多保留 5000 条事件，超出丢弃最旧事件。`done` 后重连会重放后立即结束。心跳注释 `: heartbeat <ms>` 每 15 秒一次，`retry: 1500`。

登录告警：日志匹配未登录/清晰度受限/需要大会员等信号时，任务直接 `failed`，`needsLogin: true`，`error` 与 `loginHint` 都是：

```text
请在 WSL2 中手动执行一次 BBDown login 扫码登录
```

不会自动重试，也不会读取浏览器 Cookie。`GET /api/env` 的 `loginHint` 也使用同一文案。

### 文件 / ffprobe 字段

任务结束时对 `downloads/` 中新生成或变化的 `.mp4` 逐个运行 **Windows 本机**：

```text
ffprobe -v quiet -print_format json -show_format -show_streams <绝对路径>
```

```json
{
  "path": "<项目目录>\\downloads\\videos\\合集 测试\\测试视频 01.mp4",
  "size": 16898,
  "ok": true,
  "hasVideo": true,
  "hasAudio": true,
  "width": 320,
  "height": 180,
  "resolution": "320x180",
  "videoCodec": "h264",
  "audioCodec": "aac",
  "duration": 1.5,
  "formatName": "mov,mp4,m4a,3gp,3g2,mj2",
  "warnings": []
}
```

字段：`path`（绝对路径，新产物位于 `downloads/videos/` 下）、`size`（字节，读不到 stat 时回退 `format.size`）、`ok`（视频流+音频流+有效时长都有）、`hasVideo`（排除 `attached_pic` 封面图）、`hasAudio`、`width`/`height`/`resolution`、`videoCodec`、`audioCodec`、`duration`（秒，3 位小数）、`formatName`、`warnings`（缺失流、时长无效、ffprobe 失败/JSON 无效等）。`job.files` 与 CLI 结果只列 `.mp4`；弹幕/字幕等旁路产物会回迁到 `downloads/danmaku/` 与 `downloads/subtitles/`，但不会进入 `files` 数组。

任务 `succeeded` 条件：BBDown 退出码 0、没有登录告警、没有 WSL 桥接/回迁/清理错误、至少一个新 `.mp4`、且所有 `.mp4` 的 `ok` 都为 `true`。任一不满足为 `failed`；取消为 `canceled`。失败时仍会尽量返回 `files`/`probe` 结果供定位。

### `POST /api/open-folder`

请求二选一：

```json
{ "path": "<项目目录>\\downloads\\videos\\合集 测试\\测试视频 01.mp4" }
```

```json
{ "jobId": "bbb8b4ad-c329-4a01-aa31-a1770b2090d9" }
```

- `path`：相对路径以 `downloads/` 为基准，绝对路径也必须位于其内；先用 `path.resolve` 判断包含关系，再用 `realpath` 复核，拒绝 `..`、前缀相似目录与指向 `downloads/` 外的符号链接/目录联接；必须存在；不能直接用 `path` 打开 `downloads/` 根。
- `jobId`：取该任务 `files` 中第一个仍存在的文件；没有文件时回退打开 `downloads/` 根（此路径唯一允许根的例外，同样通过校验）。
- 返回 `200`：`{ "ok": true, "opened": "<绝对路径>", "selected": true }`；文件用 `explorer.exe /select, <绝对路径>` 选中，目录则打开目录。
- 错误：`400 INVALID_PATH` / `PATH_OUTSIDE_DOWNLOADS` / `INVALID_JOB_ID` / `INVALID_REQUEST`；`404 PATH_NOT_FOUND` / `JOB_NOT_FOUND`；`500 OPEN_FAILED`。仅 Windows 支持。

其他路径：`GET /`、`GET /index.html` 返回 `public/index.html`，`public/` 下其他静态文件按安全解析提供（支持 HEAD）；未知 `/api/...` 返回 `404 NOT_FOUND`，方法错误返回 `405 METHOD_NOT_ALLOWED` 且带 `Allow` 头。

## WSL2 执行层细节

### 调用方式与编码

- `core/bili.js` 所有 WSL 调用统一用 `spawn('wsl.exe', [...])` / `spawnSync` 风格参数数组，`shell: false`；没有拼接 shell 字符串。
- 固定调用形式：

```text
wsl.exe -d <distro> --exec env \
  LANG=C.UTF-8 LC_ALL=C.UTF-8 PYTHONUTF8=1 PYTHONIOENCODING=utf-8 PYTHONDONTWRITEBYTECODE=1 \
  /usr/bin/python3 <项目目录的 WSL 路径>/core/wsl_bridge.py <action> [...]
```

- 三层中文路径 `<项目目录>` 通过 `toWslPath` 转为 `<项目目录的 WSL 路径>`；B站链接（含 `&` 等特殊字符）作为独立 argv 传入，不经过 shell，不会被转义或注入。
- WSL 输出显式 UTF-8；`decodeBytes` 仍保留 UTF-16LE/GB18030/GBK 回退用于宿主侧异常文本。
- `BILI_WSL_DISTRO` 覆盖只改变 `-d` 的目标，默认自动解析 `wsl -l -v` 的 `*` 默认发行版；当前即 `Ubuntu`（VERSION 2）。

### WSL 侧桥接（`core/wsl_bridge.py`）

五个动作，全部只用 Python 标准库：

- `inspect`：检测 FFmpeg、BBDownNext、动态凭据位置，返回 JSON；不读 `BBDown.data` 内容。
- `run <jobId> <bbdownPath> -- <bbdown args...>`：
  - 清理该任务旧的临时目录/状态；
  - 创建 `$HOME/.cache/local-bili-dl/jobs/<jobId>` 与 `state/<jobId>.json`；
  - 用 `start_new_session=True` 启动 BBDown（Linux 新会话/新进程组，PGID = BBDown PID），状态记录 `pid`/`pgid`；
  - stdout/stderr 继承给 Node；退出码原样返回（信号映射为 `128+signal`）；取消标记存在时可在启动前直接以 130 退出，不启动 BBDown。
- `cancel <jobId>`：写入取消标记；等待状态文件出现 PID；对 BBDown 进程组发 `SIGTERM`，3 秒未退出则 `SIGKILL`；确认进程组不存在后清理临时目录、状态与标记，返回 JSON。这样取消不会只杀掉 Windows 侧 `wsl.exe` 而把 Linux 的 BBDown/ffmpeg 留成孤儿。
- `harvest <jobId> <downloadsWslPath> [--danmaku] [--subtitle]`：遍历 WSL 临时目录（不跟随符号链接），只回迁：
  - `.mp4`（始终）→ `downloads/videos/`；
  - 开启弹幕时的 `.xml` 与弹幕 `.ass` → `downloads/danmaku/`；
  - 开启字幕时的 `.srt` 与字幕 `.ass` → `downloads/subtitles/`。
  
  保留相对子目录结构（例如 `videos/合集 测试/…`、`danmaku/合集 测试/…`、`subtitles/合集 测试/…`）；跳过 `.tmp`、`.m4s` 与符号链接；`videos/` 绝不混入弹幕、字幕或中间文件。同一视频的 mp4 与属于它的弹幕/字幕按“成对组”选择同一个 ` (n)` 编号并通过 `O_EXCL` 独占创建，**绝不覆盖已有文件**；复制完成后逐文件核对大小。返回 `copied[]`（source/destination/size/renamed/category/suffixIndex）与逐项错误。Node 根据返回结果写回迁日志。
- `cleanup <jobId>`：幂等删除该任务临时目录、状态文件和取消标记；Node 在任务正常结束、失败、取消的收尾阶段都会调用，取消动作内部也会清理。

### 归档分类与成对编号（2026-12-29）

`harvest` 把同一个任务的产物按类型分到三个固定分类根，并保留 WSL 临时目录中的相对子目录：

```text
downloads/
├─ videos/<相对子目录>/<视频主名>[ (n)].mp4
├─ danmaku/<相对子目录>/<视频主名>[ (n)].xml
├─ danmaku/<相对子目录>/<视频主名>[ (n)].ass
├─ subtitles/<相对子目录>/<视频主名>[ (n)].<语言>.srt
└─ subtitles/<相对子目录>/<视频主名>[ (n)].<语言>.ass
```

**BBDownNext v2.3.3 的 `.ass` 命名规则（源码 + WSL 实测）：**

- 弹幕由 `DanmakuDownload.RunAsync` 用 `Path.ChangeExtension(savePath, ".xml" / ".ass")` 生成，`savePath` 是视频保存路径，所以弹幕 `.ass`/`.xml` 与视频**同目录、同主文件名、无语言段**：`视频主名.ass`、`视频主名.xml`。在 WSL 内对该 BV 实测 `--get d --with d --with sS` 时，实际只生成了 `假如北约…还亮.ass` 和 `假如北约…还亮.xml`（该次探测没有生成字幕文件）；工作区既有真实弹幕 `.ass` 同样是这个命名。
- 字幕由 `PageAssets.MoveSubtitleToOutput` 把 `SavePath.Build` 的视频路径改成 `.<语言><扩展名>`：`视频主名.<语言>.srt`（WEB / JSON 源）或 `视频主名.<语言>.ass`（仅 INTL 非 JSON 的 ASS 成品，`SubUtil.ReadSubtitles` 中 `ext = !intl || url.Contains(".json") ? ".srt" : ".ass"`）。因此**字幕 `.ass` 一定带 `.<语言>` 段，且该段在 `.ass` 之前**，例如 `片名.zh-CN.ass`。常规 WEB 任务的字幕是 `.srt`，`.ass` 基本都是弹幕。 

**`.ass` 分流优先级：**

1. 若任务只开启弹幕，全部 `.ass` 归 `danmaku/`；只开启字幕，全部 `.ass` 归 `subtitles/`（`.xml` 始终是弹幕，`.srt` 始终是字幕）。
2. 两者都开启时，先按同目录 MP4 主名判断：`.ass` 主名与某视频主名**精确相等** → 弹幕；形如 `视频主名.<语言>.ass`（有非空语言段）→ 字幕。遇到标题本身带 `.zh-CN` 之类导致“精确匹配”和“语言后缀”同时成立时，优先按视频主名的最长前缀配对字幕，避免把字幕挂到错误视频上。
3. 文件名无法判定（例如临时目录缺少对应视频）时，若存在同主名的 `.xml` 或 ASS 头部含 BBDown 弹幕标记（`Script Updated By: BBDown` / `BBDOWN_Style` / `github.com/KaiHuaDou/BBDownNext`）则归弹幕，否则归字幕。该回退只读取临时 `.ass` 文件头 32 KiB，不修改内容，也不会把普通 ASS 字幕误认成弹幕（仅当任务同时开启两侧时才用这个歧义回退）。

**成对编号：**

- 每个视频及其对应弹幕、字幕（含多语言）组成一个“同源组”。分组后，在三个分类目录中同时寻找最小的 `n >= 0`，要求组内**所有目标文件名**均不存在，然后统一使用 ` (n)` 后缀（`n=0` 不加后缀）：
  - `视频主名.mp4` ↔ `视频主名.ass` / `视频主名.xml` / `视频主名.<语言>.srt|ass`
  - 冲突时：`视频主名 (1).mp4` ↔ `视频主名 (1).ass` / `视频主名 (1).xml` / `视频主名 (1).<语言>.srt|ass`，再冲突则整个组一起尝试 ` (2)`。
- 后缀加在**视频主名之后、语言段之前**，所以字幕是 `片名 (1).zh-CN.srt`，不是 `片名.zh-CN (1).srt`。
- 只要组内任一文件发生冲突（即使只有某个字幕/弹幕冲突），整个组就一起换到下一个编号，保证配对不脱节。所有文件用 `O_EXCL` 独占创建；若写入中遇到竞争冲突，会回滚本组本轮已创建的新文件并重试下一个编号，绝不覆盖既有文件。
- `.tmp`、`.m4s`、符号链接不会进入分类目录；分类目录本身若被同名文件或符号链接占用会报错，不会绕过。

### 用 PotPlayer 加载分目录的弹幕/字幕

- PotPlayer 默认只会自动查找**视频所在目录**里与视频同名的外挂字幕；现在弹幕在 `downloads/danmaku/`、对白字幕在 `downloads/subtitles/`，不要把分目录再搬回 `videos/`，直接手动载入即可。
- **弹幕**：播放 `downloads/videos/.../片名 (n).mp4` 后，右键 → 字幕 → 添加/载入字幕（不同版本/汉化的菜单名可能是“添加字幕”或“载入字幕”），选择 `downloads/danmaku/.../片名 (n).ass`；也可以把该 `.ass` 文件直接拖到 PotPlayer 窗口。注意编号必须对应：`片名 (1).mp4` 配 `片名 (1).ass`。`.xml` 是网页弹幕原始数据，不是播放器字幕，不要选它。
- **对白字幕**：同样从 `downloads/subtitles/` 选择 `片名 (n).zh-CN.srt`（或 INTL 来源的 `片名 (n).zh-CN.ass`）。PotPlayer 支持手动加载外挂 ASS/SRT；加载 ASS 弹幕时保留“使用字幕中的样式/特效”，否则位置和颜色可能不对。
- **同时显示对白字幕与弹幕**：PotPlayer 常规只挂一条外挂字幕；较新/特定版本可在“字幕 → 次字幕/多字幕”里再选一条（外挂次字幕支持与格式随版本而异）。如果你的版本不支持两条外挂字幕同时显示，可以用 xy-SubFilter 等外部字幕渲染插件，或用独立弹幕窗口工具，或按需在弹幕与对白字幕之间切换。不要在播放器里同时加载同名的弹幕 `.ass` 和把 `.xml` 当字幕。
- 如果希望尽量自动加载，可在 PotPlayer 的“选项 → 字幕”里查看本版本是否支持添加字幕搜索文件夹，把 `downloads/danmaku` 和 `downloads/subtitles` 加进去；由于弹幕和视频同名而字幕还带语言段，仍建议按编号手动载入更稳妥。

参考：[PotPlayer 外挂 ASS 弹幕挂载说明](https://github.com/Restay152/potplayer-danmaku-daemon)、[PotPlayer 双字幕讨论](https://bbs.acgrip.com/forum.php?mod=viewthread&tid=13393)。

### 一次任务的完整流程

1. Windows 端校验输入、选项，生成/使用服务端任务 UUID（服务端通过 `jobId` 传入，CLI 自动生成）。
2. 通过 `inspect` 取得 WSL 发行版、Linux FFmpeg、BBDownNext、动态凭据路径和 `jobsRoot`；检查配置文件存在、WSL 内 FFmpeg ≥ 5.0、BBDown 可执行、Windows ffprobe 可用。
3. 记录 Windows `downloads/` 的递归 `.mp4` 快照（路径 + size + mtimeMs），创建 `downloads/`。
4. 用 WSL argv 数组启动 `wsl_bridge.py run`；BBDown 在 WSL 原生临时目录下载/混流，`stdout`/`stderr` 经 SSE `log` 事件实时送给页面。
5. 任务成功/失败结束（非取消）后，若未取消：先再扫描一次 Windows `downloads/`（移动前快照），调用 `harvest` 将产物按类型安全复制回 `downloads/videos/`、`downloads/danmaku/`、`downloads/subtitles/`（同源组共享后缀编号）；然后总是调用 `cleanup` 删除 WSL 临时目录/状态，再递归扫描 `downloads/`（移动后快照，包含 `videos/` 子目录），对快照差集 `.mp4` 用 Windows `ffprobe` 验片。
6. 取消时：`cancel` 在 WSL 内终止进程组并清理临时目录/状态；Node 等待 `wsl.exe` 退出与桥接取消/清理结果后再给出 `canceled`。取消请求在回迁开始前到达时不会回迁本次临时目录里的残留产物；如果回迁已经开始，已复制出的文件会保留，任务仍标为 `canceled`。非取消的失败（例如部分分 P 失败但已产生文件）仍会尝试回迁已有产物并验片，但任务保持 `failed`。无论成功、失败、取消都会清理临时目录。
7. 结果状态、消息、`files` 和 SSE `probe`/`done` 事件按原契约输出。

取消期间若 WSL 侧桥接在宽限时间内仍未让 `wsl.exe` 退出，Node 会记录错误并强制结束该 Windows 侧 `wsl.exe` 进程作为兜底；正常情况下不会走到兜底。

## Windows 侧保留与 Smart App Control

- Smart App Control 保持开启，本项目没有关闭、改策略或绕过。Windows 原版 `BBDownNext` 程序集仍被拦截（`FileLoadException 0x800711C7`），但执行层已经迁到 WSL2，不再调用 Windows BBDown。
- Windows 侧已装的 `.NET SDK 10.0.405`、`.NET SDK 11.0.101`、Windows 版 `BBDownNext 2.3.3` 全部保留；等待你确认是否清理。Windows FFmpeg 9.0.2 也保留（目前只使用其 `ffprobe`）。
- WSL2 是独立的 Linux 环境，不受 Windows Smart App Control 限制；这属于架构迁移，不是绕过 Windows 代码完整性策略。

## 已完成验收（2026-12-28 / 2026-12-29）

- WSL 内真实运行 `--version`、`--help`、`login --help` 全部退出 0；实际读取项目根 `BBDown.config` 做 `--info-only` 解析检查退出 0，未下载文件；验证了配置逗号后空格、`--get av`、`--mux mpeg4`、多次 `--with`。
- `node cli.js env`：`runtime: "wsl2"`、`wslDistro: "Ubuntu"`、`bbdown.available: true`、版本 `2.3.3`、`ffmpeg.available: true`、版本 `8.0.1-3ubuntu2`、`meetsMinimum: true`、Windows ffprobe `9.0.2-full`；`loggedIn` 始终为布尔值（2026-12-28 首验时为 `false`，2026-12-29 复核已检测到凭据，为 `true`）。
- 正式启停：`start.bat` 与 `start.vbs` 在中文路径下启动成功，`GET /api/health` 与 `GET /api/env` 均 200；非法输入 `POST /api/jobs` 均 400 JSON 且不入队；`stop.bat` 后 PID 文件删除、3460 释放；3000/3456 无变化；端口占用日志出现 `EADDRINUSE`；三个脚本仍为纯 ASCII + CRLF + 无 BOM。
- WSL2 模拟 BBDown 集成验收全部通过：成功下载与双 mp4 + `.xml/.ass/.srt` 旁路产物回迁（`.tmp/.m4s` 不迁移）、` (1)` 同名避让且原文件哈希不变、串行队列、SSE 事件与 `lastEventId` 重放、排队取消、运行中取消后 WSL 父子进程全部消失且 job/state/cancel 文件清空、无残留 `fake-BBDown`/ffmpeg 进程、未登录标识与提示、CLI 纯 JSON stdout。
- 动态凭据测试：在 WSL 临时目录构造一个 `.dotnet/tools/.store/bbdownnext/7.7.7/...` 测试布局并放入一个非真实凭据的测试标记 `BBDown.data`，`/api/env` 的 `loggedIn` 正确变为 `true`，路径解析到 `7.7.7/.../any/BBDown.data`；没有写死 `2.3.3`，没有读取该文件内容；测试布局随后删除。
- 无头 Chrome 页面的实际验收全部通过：环境/登录提示、非法表单、成功任务、SSE 实时日志、双文件验片与“打开所在文件夹”按钮、运行中取消按钮及取消后状态。
- **2026-12-29 归档改造验收**：在 WSL 内用模拟 BBDown 跑了两个同名任务（只用独立测试子目录 `归档测试_20261229/`）：同时含 `.mp4`、弹幕 `.ass`/`.xml`、字幕 `.srt` 与 INTL 风格 `.zh-CN.ass` 的首轮正确分流到 `videos/`、`danmaku/`、`subtitles/`（`.tmp/.m4s` 与符号链接不入库）；第二轮全部同步得到 ` (1)` 后缀（`片名 (1).mp4`、`片名 (1).ass`、`片名 (1).xml`、`片名 (1).zh-CN.srt`、`片名 (1).zh-CN.ass`），原文件哈希不变；ffprobe、`POST /api/open-folder` 防穿越、`start.bat`/`stop.bat` 均正常；验收后只清理测试子目录，工作区原有下载文件哈希前后完全一致。
- 本轮未触发：真实资源管理器成功弹窗（为避免自动弹出，只验证了防穿越拒绝、打开调用代码和页面按钮）；自动打开浏览器使用 `BILI_NO_BROWSER=1` 抑制，未做人工弹窗验收；未重新发起真实 B 站下载。
- 当前 WSL 内已检测到登录凭据；换号或重新登录时可按下面步骤操作。

## 登录与首次真实下载

当前 WSL 内已存在 `BBDown.data`（`loggedIn: true`，仅检查存在性）；换号或重新登录时，登录动作需要你在能看终端的 Ubuntu 会话中完成。

### 1. 手动扫码登录（在 Windows 终端）

```bat
wsl -d Ubuntu -- bash -c "~/.local/bin/BBDown login"
```

也可以在 Ubuntu 终端里直接执行 `$HOME/.local/bin/BBDown login`。二维码会显示在终端；登录成功后 BBDownNext 会把凭据写入 WSL 内的 `$HOME/.local/bin/BBDown.data`。**不要把这个文件发到群里、网盘或任何仓库。** 登录是 WEB 通道；需要 TV/APP 通道时用 `BBDown login --tv` / `BBDown login --app`（本项目默认走 WEB 配置/凭据）。

### 2. 确认环境已识别登录

在项目目录的 Windows 终端：

```bat
cd /d "<项目目录>"
node cli.js env
```

确认 `wslDistro` 为 `Ubuntu`、`bbdown.available` 为 `true`、`loggedIn` 为 `true`。若仍为 `false`，检查登录是否完成或 BBDown 是否使用了不同的可执行路径/凭据目录；`credentials.path` 必需与登录写入的目录一致。也可以手动查看状态（可能显示昵称/等级）：`wsl -d Ubuntu -- bash -c "~/.local/bin/BBDown login status"`。

### 3. 首测 `BV1CQUazqEVY`

推荐用项目的正式入口，让 WSL 临时目录、回迁、Windows ffprobe 验片整条链路一起验证：

```bat
cd /d "<项目目录>"
node cli.js download BV1CQUazqEVY --verbose
```

或启动网页：

```bat
start.bat
```

在页面输入 `BV1CQUazqEVY`，按需勾选全部选集/弹幕/字幕后提交。成功后 mp4 在 `downloads/videos/`、弹幕在 `downloads/danmaku/`、字幕在 `downloads/subtitles/`；`/api/jobs` 的 `files[]` 给出视频绝对路径、分辨率、音视频编码、时长、大小与告警（只列 `.mp4`）；页面“打开所在文件夹”可在资源管理器中选中对应分类目录里的文件。

## 开发/测试覆盖

- `BILI_WSL_DISTRO`：覆盖 WSL 发行版。
- `BILI_WSL_BBDOWN_PATH`：覆盖 WSL 内 BBDown 可执行路径（WSL 路径）。
- `BILI_NO_BROWSER=1`：`start.bat` / `start.vbs` 不自动打开浏览器（仍启动并做健康检查）。
- `BILI_STDIO_LOG=1`：由 `start.bat` 设置，告诉 `server.js` 日志已由脚本重定向到 `logs\server.log`，服务自身不再重复写；日常无需手动设置。
- 测试用的假 BBDown 放在 WSL 临时目录并仅通过 `BILI_WSL_BBDOWN_PATH` 注入，不在项目源码中。
