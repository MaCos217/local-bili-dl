# 快速上手指南（local-bili-dl）

纯 **Node.js 18+ 原生模块 + 本机 FFmpeg / ffprobe + 浏览器内扫码登录** 的本地 B 站视频下载器。无需 WSL2、无需第三方下载器、零 npm 依赖、不用 `npm install`，服务仅监听本机 `127.0.0.1:3460`。

## 1. 准备环境（只需两样）

| 依赖 | 要求 | 说明 |
| --- | --- | --- |
| **Node.js** | v18.0 或更高版本 | 使用内置 `fetch`、流式下载与 `http` 服务，无需安装任何 npm 包 |
| **FFmpeg / ffprobe** | 5.0 或更高版本 | 用于音视频无损混流（`-c copy`）与落盘验片；放入系统 `PATH` 或项目 `tools/` 目录即可 |

在终端执行以下两条命令确认环境就绪：

```bat
node -v
ffmpeg -version
```

> **Windows 快捷安装 FFmpeg**：如果尚未安装，可直接运行 `winget install Gyan.FFmpeg`，安装完成后重新打开终端即可；也可以把 `ffmpeg.exe` 与 `ffprobe.exe` 放到项目根目录下的 `tools/` 文件夹中。

## 2. 启动服务

- **Windows 推荐**：直接双击项目根目录的 `start.bat`（或无黑框后台启动 `start.vbs`），服务就绪后会自动打开浏览器访问 <http://127.0.0.1:3460>。
- **跨平台命令行**：

```bash
node server.js
```

停止服务：Windows 下双击 `stop.bat`；命令行启动的直接按 `Ctrl + C`。

## 3. 浏览器内扫码登录

1. 打开 <http://127.0.0.1:3460>，点击页面右上角的 **「扫码登录」** 按钮。
2. 使用手机哔哩哔哩 App 扫描弹窗中的二维码并确认登录。
3. 登录成功后，会话凭据仅保存在项目根目录的 `bili-session.json`（权限 `0600`），前端接口永不回传 Cookie 内容。
4. 如需切换账号或退出，点击右上角 **「已登录（切换/退出）」** 即可。

> 未登录也可以以游客模式下载，但高清晰度（1080P+ / 4K / 杜比 / HDR）与部分字幕需要扫码登录后才能获取。

## 4. 下载视频与查看产物

1. 在左侧输入框粘贴 **BV 号**（如 `BV1...`）、**B 站视频链接** 或 **b23.tv 短链**。
2. 按需选择 **清晰度偏好**（默认最高 / 4K / 1080P60 / 1080P 高码率 / 1080P / 720P / 480P），以及 **全部选集 / 分 P**、**弹幕（XML）**、**字幕（SRT）**。
3. 点击 **「加入下载队列」**，右侧实时终端会输出下载与 FFmpeg 混流进度，完成后自动运行 `ffprobe` 校验音画双流并展示详细参数。
4. 产物自动按类别归档（重名时自动追加 ` (1)` 编号，绝不覆盖已有文件）：
   - 默认保存在项目目录下的 `downloads/videos/`、`downloads/danmaku/`、`downloads/subtitles/`；
   - 如需改存到其他位置，在左侧 **「保存目录」** 点击 **「更改」**，可弹出系统文件夹选择窗口或直接输入完整路径（配置仅存于本地 `bili-settings.json`，随时可一键恢复默认）。

也可以直接使用命令行：

```bash
node cli.js env
node cli.js download BV1xxxxxxxxx --danmaku --subtitle --verbose
```

## 5. 常见问题与安全提示

- **端口 3460 被占用**：Windows 下先运行 `stop.bat`，排查日志可查看 `logs/server.log`。
- **提示找不到 FFmpeg / ffprobe**：确认已将 FFmpeg 的 `bin` 目录加入系统 `PATH` 并重启终端，或将 `ffmpeg.exe` 与 `ffprobe.exe` 放入项目 `tools/` 目录；也可以直接在网页左侧 **「FFmpeg 路径 → 更改」** 中手动选择 `ffmpeg.exe` 或其所在目录。
- **隐私与安全**：`bili-session.json`、`bili-settings.json`、`downloads/`、`logs/` 均已加入 `.gitignore`。**切勿将 `bili-session.json` 发送给他人或提交到 Git 仓库。**
- 下载内容仅限个人合法学习与备份使用，请遵守 B 站用户协议及相关版权规定。更多架构与 API 细节见 [README.md](README.md)。
