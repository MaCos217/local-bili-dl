# 给朋友的上手说明（local-bili-dl）

Windows 上跑一个本地网页 + Node.js 服务，真正的下载与混流交给 **WSL2 Ubuntu** 里的 **BBDownNext + FFmpeg**。服务只监听 `127.0.0.1:3460`，不向公网开放。零 npm 依赖，不用 `npm install`。

## 1. 准备环境

| 位置 | 需要 |
| --- | --- |
| Windows | Node.js 18+；`ffprobe` 在 PATH 中（安装 FFmpeg 时附带，用于验片） |
| WSL2 Ubuntu | `python3`、`ffmpeg` / `ffprobe`（≥ 5.0）、BBDownNext（实测 v2.3.3） |

- 确认 WSL2 与默认发行版：`wsl -l -v`。
- BBDownNext 用官方 `BBDown-linux-x64` 独立单文件版即可（本项目走 WSL，不用 Windows 版 BBDown）。放进 WSL 并加执行权限：

```bash
mkdir -p ~/.local/bin
install -m 755 ./BBDown-linux-x64 ~/.local/bin/BBDown
~/.local/bin/BBDown --version
```

程序会自动按顺序查找：`~/.local/bin/BBDown`、`~/.dotnet/tools/BBDown`、`/usr/local/bin/BBDown`、PATH 中的 `BBDown`。装在别处时，启动前用 `BILI_WSL_BBDOWN_PATH` 指定 WSL 内路径。

## 2. 复制配置文件（必做）

```bat
copy BBDown.config.example BBDown.config
```

> **复制为 `BBDown.config` 后启动。** `BBDown.config` 已被 `.gitignore` 排除，不会进入仓库；`BBDown.config.example` 是不含个人信息的模板。要改画质/编码/内容偏好，编辑复制后的 `BBDown.config`。

## 3. 登录自己的 B 站账号

在 Windows 终端扫码登录：

```bat
wsl -d Ubuntu -- bash -c "~/.local/bin/BBDown login"
```

BBDown 不在 `~/.local/bin/` 时换成实际路径。登录成功后凭据写在 WSL 内 BBDown 可执行文件同目录的 `BBDown.data`（独立单文件版即 `~/.local/bin/BBDown.data`）。**不要把这个文件发给任何人，也不要提交到仓库。**

## 4. 检查环境

在项目目录打开终端：

```bat
node cli.js env
```

确认输出里这些为 `true`：`bbdown.available`、`ffmpeg.available`、`ffmpeg.meetsMinimum`、`ffprobe.available`、`config.exists`、`loggedIn`。若 `loggedIn` 为 `false`，核对 `credentials.path` 是否就是登录写入的位置。`warnings` 数组会直接指出缺什么。

## 5. 启动与使用

- 双击 `start.bat`（或执行 `node server.js`），浏览器访问 <http://127.0.0.1:3460>。
- 命令行也能用：`node cli.js download BV号 --verbose`。
- 停止：运行 `stop.bat`。下载进行中请先在页面点「取消」，再停服务。
- WSL 默认发行版不是 Ubuntu 时，启动前执行 `set "BILI_WSL_DISTRO=你的发行版名"`。

## 6. 常见问题

- **端口被占用**：先 `stop.bat`；日志在 `logs/server.log`（运行时生成，已被忽略）。
- **找不到 BBDown**：先确认 `~/.local/bin/BBDown --version` 可执行；不行就用 `BILI_WSL_BBDOWN_PATH` 指向真实路径。
- **Windows ffprobe 缺失**：把 FFmpeg 的 `bin` 目录加入 PATH 后重开终端，再跑 `node cli.js env`。
- **Windows 版 BBDown 被 Smart App Control 拦截**：本项目不依赖 Windows 版 BBDown。

## 7. 不要提交或分享

`downloads/`、`logs/`、`BBDown.config`、`BBDown.data*` 以及任何 Cookie / Token / 凭据文件都不要进仓库或发给别人，`.gitignore` 已排除它们。下载内容仅限个人合法使用，请遵守 B 站用户协议与版权规定。更详细的实现与验收记录见 [README.md](README.md)。
