<p align="center">
  <a href="https://www.waveterm.dev">
	<picture>
		<source media="(prefers-color-scheme: dark)" srcset="./assets/wave-dark.png">
		<source media="(prefers-color-scheme: light)" srcset="./assets/wave-light.png">
		<img alt="Wave Terminal 标志" src="./assets/wave-light.png" width="240">
	</picture>
  </a>
  <br/>
</p>

# Wave Terminal 智能体工作区

[![FOSSA 许可证检查状态](https://app.fossa.com/api/projects/git%2Bgithub.com%2Fwavetermdev%2Fwaveterm.svg?type=shield)](https://app.fossa.com/projects/git%2Bgithub.com%2Fwavetermdev%2Fwaveterm?ref=badge_shield)

本项目基于 [Wave Terminal 原版仓库](https://github.com/wavetermdev/waveterm)。打开 **Wave 配置 → 智能体（Wave Config → Agents）**，添加智能体后，即可在面板中选择 Codex、Claude Code 或兼容 ACP 的智能体。可选模型、权限和会话操作由所选智能体提供。

![Wave Terminal 工作区截图](./assets/wave-screenshot.webp)

## 主要功能

- **智能体面板**支持选择工作区、切换历史会话、查看工具调用，以及批准或拒绝执行请求。
- **持久 SSH 会话**支持自动重连。网络中断、切换网络或重启 Wave 后，可以继续使用原来的远程终端。
- **工作区布局**支持拖放终端、编辑器、浏览器和智能体面板。每个区块都可以单独全屏，也可以随时恢复多区块布局。
- **文件编辑与预览**支持直接编辑远程文件并高亮语法，也可以预览 Markdown、图片、视频、PDF、CSV 和目录。
- **命令区块**可以单独运行命令并查看执行状态。
- **远程连接**支持一键打开远程终端和文件系统。密钥及凭据由本机系统的安全存储保存，可在 SSH 会话中使用。
- **界面设置**支持自定义标签页主题、终端样式和背景图片。
- **命令行工具** `wsh` 可以操作工作区并在终端会话之间共享数据。`wsh file` 支持在本机与 SSH 主机之间复制和同步文件。

## 文件与语音输入

- **文件面板（Files）** 通过 SFTP 浏览 SSH 连接上的文件。Markdown 预览以文档所在目录解析图片，例如 `![](图片/image005.png)`。
- **智能体语音输入** 使用本地 SenseVoiceSmall INT8 模型。打包脚本会下载并校验缺失的模型，再将模型放入应用。首次从源码打包需要网络访问模型下载地址。见 [模型清单](build/voice-model/model.json)。

## 内置浏览器

每个 Wave 标签页（T1、T2 等）有一个浏览器实例。通过浏览器区块右上角的 **齿轮 → CDP 和代理设置**，配置本标签页的代理、CDP 和 HTTP 请求头及响应头。保存后应用到本浏览器的后续请求。同一浏览器中的网页标签共享 Cookie 和网站存储。没有设置区块主页或默认主页时，浏览器打开空白页。

「清除历史记录」清理本浏览器各网页标签的前进和后退记录。「清除 Cookie 和存储」清理本浏览器的网站数据。关闭 Wave 标签页会清理其浏览器数据。Chromium 占用的目录在 Wave 下次启动时移除。直接退出 Wave 会保留标签页的浏览器数据。升级自共用浏览器数据的旧版本时，各标签页需重新登录网站并配置代理或 CDP。

启用 CDP 后，设置页会显示可复制的命令，使用工作区 ID 前 8 位加下划线和标签名作为会话名。多个浏览器同时启用 CDP 时，各自使用不同的端口。

```sh
playwright-cli -s=2b147139_T3 attach --cdp=http://127.0.0.1:9226
```

### 浏览器代理

网页块的代理设置，类似 ZeroOmega 的情景模式。支持以下四种模式：

| `web:proxymode` | 说明 |
| --- | --- |
| `system`（默认） | 跟随系统代理 |
| `direct` | 直连，不使用代理 |
| `fixed` | 使用固定代理服务器，由 `web:proxyserver` 指定 |
| `pac` | 使用 PAC 脚本，由 `web:proxypacurl` 指定，可按站点自动切换 |

| 配置项 | 类型 | 说明 |
| --- | --- | --- |
| `web:proxyserver` | 字符串 | `fixed` 模式下的代理地址，例如 `http://127.0.0.1:7890` 或 `socks5://127.0.0.1:1080` |
| `web:proxybypass` | 字符串 | `fixed` 模式下不走代理的主机，逗号分隔，例如 `*.example.com,10.0.0.0/8`。localhost 始终不走代理 |
| `web:proxypacurl` | 字符串 | `pac` 模式下的 PAC 脚本，可以是 http(s) 地址、`file://` 地址，或本地绝对路径（如 `/path/to/proxy.pac`、`~/proxy.pac`） |

```json
{
  "web:proxymode": "fixed",
  "web:proxyserver": "http://127.0.0.1:7890",
  "web:proxybypass": "*.corp.example.com,10.0.0.0/8"
}
```

若页面提示代理连接失败，请检查当前浏览器的代理地址及服务状态。

### 设置界面

在浏览器配置页修改代理时，表单会自动保存。

- 下拉框修改后立即保存。
- 文本框在失去焦点或按回车后保存。

## 安装

Wave Terminal 支持 macOS、Linux 和 Windows。使用原版请参阅[安装指南](https://docs.waveterm.dev/gettingstarted)或前往[原版下载页](https://www.waveterm.dev/download)。要从源码构建本分支，请参阅下方的构建说明。

### 最低系统要求

| 平台 | Wave 桌面应用 | `wsh` 辅助程序 |
| --- | --- | --- |
| macOS | macOS 11 或更高版本（arm64、x64） | macOS 11 或更高版本（arm64、x64） |
| Windows | Windows 10 1809 或更高版本（x64） | Windows 10 或更高版本（x64） |
| Linux | glibc 2.28 或更高版本（arm64、x64），如 Debian 10、RHEL 8 或 Ubuntu 20.04 | x64 需要 Linux 内核 2.6.32 或更高版本，arm64 需要内核 3.1 或更高版本 |

## 开发计划

各版本的目标见[项目路线图](./ROADMAP.md)。要参与原版项目的讨论，可以加入 [Discord 社区](https://discord.gg/XfvZ334gwU)或在原版仓库[提交功能建议](https://github.com/wavetermdev/waveterm/issues/new/choose)。

## 原版项目链接

- [官方网站](https://www.waveterm.dev)
- [下载页面](https://www.waveterm.dev/download)
- [使用文档](https://docs.waveterm.dev)
- [X 官方账号](https://x.com/wavetermdev)
- [Discord 社区](https://discord.gg/XfvZ334gwU)

## 从源码构建

开发环境与构建步骤见[构建指南](BUILD.md)。

### 打包脚本

未安装 [Task](https://taskfile.dev/) 时，可使用构建脚本打包。产物位于 `make/` 目录。

- **macOS** 脚本支持为 arm64 和 x64 生成 `.zip` 和 `.dmg` 安装包。

  ```sh
  ./build/package-mac.sh
  ./build/package-mac.sh --arm64   # 附加参数会传给 electron-builder
  ```

- **Windows** 脚本可为当前系统架构生成 `.exe`、`.msi` 和 `.zip` 安装包。运行前请确认能在命令行调用 `zig`。

  ```powershell
  powershell -ExecutionPolicy Bypass -File .\build\package-win.ps1
  powershell -ExecutionPolicy Bypass -File .\build\package-win.ps1 --x64
  ```

代码签名和公证使用的环境变量见各打包脚本开头的注释。

## 参与贡献

Wave 使用 GitHub 议题跟踪问题。提交改动前，请阅读[贡献指南](CONTRIBUTING.md)，了解[参与方式](CONTRIBUTING.md#contributing-to-wave-terminal)和[提交前的准备工作](CONTRIBUTING.md#before-you-start)。

## 许可证

Wave Terminal 采用 Apache-2.0 许可证。第三方依赖及其许可证见[致谢清单](./ACKNOWLEDGEMENTS.md)。
