# emain/

> L2 | 父级：[/CLAUDE.md](../CLAUDE.md)

browser-settings.ts：监听配置更新，立即应用 Web 请求头、响应头、代理和 CDP。
authkey.ts：给 Wave 本地服务请求注入认证头。
emain.ts：编排 Electron 启动、应用事件和退出。启动内置语音任务。按设置启动 CDP。
emain-activity.ts：记录窗口活跃状态和终端命令计数。
emain-builder.ts：创建和索引 Builder 窗口。
emain-events.ts：分发服务端事件。
emain-ipc.ts：初始化 Electron 主进程 IPC，注册本机转写入口。
emain-log.ts：将主进程日志写入 Wave 数据目录。
emain-menu.ts：构建操作系统应用菜单。
emain-platform.ts：确定数据目录、配置目录和平台路径。
emain-tabview.ts：创建和索引工作区标签页的 WebContents。为空白弹窗和表单弹窗保留原生窗口。
emain-util.ts：提供窗口缩放、导航和按键处理。
emain-voice.ts：校验 Wave 页面身份。验证 SenseVoice 缓存后清理旧版 Whisper 权重。启动和取消转写进程。
emain-voice-worker.ts：在独立进程用 sherpa-onnx 和 SenseVoice 解码 PCM 样本。
voice-transcript.ts：限制听写结果为中文与英文。检测偏离时按指定语言重试。用 OpenCC 转换为简体。
voice-transcript.test.ts：验证中英输出、简体转换与识别语言回退。
emain-wavesrv.ts：启动 Wave 后端进程并等待就绪。
emain-web.ts：将网页控制命令转发到对应的 WebContents。
emain-window.ts：创建、索引和恢复工作区窗口。
emain-wsh.ts：连接 Wave 后端。通过系统加密存取密文，向调用端提示钥匙串恢复步骤。
launchsettings.ts：在后端启动前读取窗口启动设置。
preload-webview.ts：提供嵌入网页的输入事件桥接。
preload.ts：暴露 Wave 页面 IPC，包含语音转写、取消与进度。
updater.ts：配置应用更新渠道和更新流程。
webcdp.ts：通过 Electron Debugger 向 Playwright 暴露 Web 区块。开启时建立端点，关闭时分离会话。
webproxy.ts：将代理设置转换为专用 Web 会话的代理配置。

[PROTOCOL]: Update this header on change, then check AGENTS.md
