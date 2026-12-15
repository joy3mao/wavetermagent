<p align="center">
  <a href="https://www.waveterm.dev">
	<picture>
		<source media="(prefers-color-scheme: dark)" srcset="./assets/wave-dark.png">
		<source media="(prefers-color-scheme: light)" srcset="./assets/wave-light.png">
		<img alt="Wave Terminal Logo" src="./assets/wave-light.png" width="240">
	</picture>
  </a>
  <br/>
</p>

# Wave Terminal Agent

<div align="center">

[English](README.md) | [한국어](README.ko.md) | [繁體中文](README.zh-TW.md)

</div>

[![FOSSA Status](https://app.fossa.com/api/projects/git%2Bgithub.com%2Fwavetermdev%2Fwaveterm.svg?type=shield)](https://app.fossa.com/projects/git%2Bgithub.com%2Fwavetermdev%2Fwaveterm?ref=badge_shield)

这是基于 Wave Terminal 的 Agent 工作区 fork。打开 **Wave Config → Agents** 配置代理，然后在 Agent 面板选择 Codex、Claude Code 或 ACP 代理。可用模型、权限和会话操作取决于所选代理。

Wave also supports durable SSH sessions that survive network interruptions and restarts, with automatic reconnection. Edit remote files with a built-in graphical editor and preview files inline without leaving the terminal.

![WaveTerm Screenshot](./assets/wave-screenshot.webp)

## Key Features

- Agent panel with session history, workspace selection, tool calls, and interactive approval requests
- Durable SSH Sessions - Remote terminal sessions survive connection interruptions, network changes, and Wave restarts with automatic reconnection
- Flexible drag & drop interface to organize terminal blocks, editors, web browsers, and AI assistants
- Built-in editor for editing remote files with syntax highlighting and modern editor features
- Rich file preview system for remote files (markdown, images, video, PDFs, CSVs, directories)
- Quick full-screen toggle for any block - expand terminals, editors, and previews for better visibility, then instantly return to multi-block view
- Command Blocks for isolating and monitoring individual commands
- One-click remote connections with full terminal and file system access
- Secure secret storage using native system backends - store API keys and credentials locally, access them across SSH sessions
- Rich customization including tab themes, terminal styles, and background images
- Powerful `wsh` command system for managing your workspace from the CLI and sharing data between terminal sessions
- Connected file management with `wsh file` - seamlessly copy and sync files between local and remote SSH hosts

## 文件与语音输入

- **Files** 通过 SFTP 浏览 SSH 连接上的文件。Markdown 预览以文档所在目录解析图片，例如 `![](图片/image005.png)`。
- **Agent 语音输入** 使用本地 SenseVoiceSmall INT8 模型。打包脚本会下载并校验缺失的模型，再将模型放入应用。首次从源码打包需要网络访问模型下载地址。见 [模型清单](build/voice-model/model.json)。

## 内置浏览器

在 **Wave Config → Browser** 配置 Web 区块共用的代理、CDP 端口及请求头和响应头。设置保存后生效。每组请求头和响应头可以增删多行，点击 **Save** 后用于后续请求。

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
| `web:proxyserver` | string | `fixed` 模式下的代理地址，例如 `http://127.0.0.1:7890` 或 `socks5://127.0.0.1:1080` |
| `web:proxybypass` | string | `fixed` 模式下不走代理的主机，逗号分隔，例如 `*.example.com,10.0.0.0/8`。localhost 始终不走代理 |
| `web:proxypacurl` | string | `pac` 模式下的 PAC 脚本，可以是 http(s) 地址、`file://` 地址，或本地绝对路径（如 `/path/to/proxy.pac`、`~/proxy.pac`） |

```json
{
  "web:proxymode": "fixed",
  "web:proxyserver": "http://127.0.0.1:7890",
  "web:proxybypass": "*.corp.example.com,10.0.0.0/8"
}
```

> 所有 Web 区块共用代理。若页面提示代理连接失败，请检查代理地址及服务状态。

### 设置界面

在 Wave Config 中选择 **Browser** 条目，即可通过表单修改代理设置：

- 下拉框修改后立即保存。
- 文本框在失去焦点或按回车后保存。

## Installation

Wave Terminal works on macOS, Linux, and Windows.

For upstream Wave Terminal, platform-specific installation instructions can be found [here](https://docs.waveterm.dev/gettingstarted).

Upstream Wave Terminal binaries are available from: [www.waveterm.dev/download](https://www.waveterm.dev/download).

### Minimum requirements

Wave Terminal runs on the following platforms:

- macOS 11 or later (arm64, x64)
- Windows 10 1809 or later (x64)
- Linux based on glibc-2.28 or later (Debian 10, RHEL 8, Ubuntu 20.04, etc.) (arm64, x64)

The WSH helper runs on the following platforms:

- macOS 11 or later (arm64, x64)
- Windows 10 or later (x64)
- Linux Kernel 2.6.32 or later (x64), Linux Kernel 3.1 or later (arm64)

## Roadmap

Wave is constantly improving! Our roadmap will be continuously updated with our goals for each release. You can find it [here](./ROADMAP.md).

Want to provide input to our future releases? Connect with us on [Discord](https://discord.gg/XfvZ334gwU) or open a [Feature Request](https://github.com/wavetermdev/waveterm/issues/new/choose)!

## Links

- Homepage &mdash; https://www.waveterm.dev
- Download Page &mdash; https://www.waveterm.dev/download
- Documentation &mdash; https://docs.waveterm.dev
- X &mdash; https://x.com/wavetermdev
- Discord Community &mdash; https://discord.gg/XfvZ334gwU

## Building from Source

See [Building Wave Terminal](BUILD.md).

### Packaging scripts

Standalone packaging scripts are provided for when [Task](https://taskfile.dev/) is not installed. Both produce artifacts in `make/`.

- **macOS** (`build/package-mac.sh`): builds arm64 and x64 `.zip` and `.dmg` packages.

  ```sh
  ./build/package-mac.sh
  ./build/package-mac.sh --arm64   # extra arguments are passed to electron-builder
  ```

- **Windows** (`build/package-win.ps1`): builds `.exe`, `.msi` and `.zip` packages for the host architecture. Requires `zig` on `PATH`.

  ```powershell
  powershell -ExecutionPolicy Bypass -File .\build\package-win.ps1
  powershell -ExecutionPolicy Bypass -File .\build\package-win.ps1 --x64
  ```

Code signing and notarization are read from environment variables. See the header comments in each script for the variable names.

## Contributing

Wave uses GitHub Issues for issue tracking.

Find more information in our [Contributions Guide](CONTRIBUTING.md), which includes:

- [Ways to contribute](CONTRIBUTING.md#contributing-to-wave-terminal)
- [Contribution guidelines](CONTRIBUTING.md#before-you-start)

### Sponsoring Wave ❤️

If Wave Terminal is useful to you or your company, consider sponsoring development.

Sponsorship helps support the time spent building and maintaining the project.

- https://github.com/sponsors/wavetermdev

## License

Wave Terminal is licensed under the Apache-2.0 License. For more information on our dependencies, see [here](./ACKNOWLEDGEMENTS.md).
