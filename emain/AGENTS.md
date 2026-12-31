# emain/

> L2 | 父级：[/CLAUDE.md](../CLAUDE.md)

browser-settings.ts：按 Wave 标签页维护持久浏览器会话。应用代理、HTTP 头和 CDP。清理已删除的会话。
browser-devtools.ts：将 Chromium 开发者工具叠放于所属窗口的活动标签视图上方。网页销毁时释放工具视图。
authkey.ts：给 Wave 本地服务请求注入认证头。
emain.ts：编排 Electron 启动、应用事件和退出。启动内置语音任务。打开窗口前移除已关闭标签页的浏览器目录。
emain-activity.ts：记录窗口活跃状态和终端命令计数。
emain-builder.ts：创建和索引 Builder 窗口。
emain-events.ts：分发服务端事件。
emain-ipc.ts：初始化主进程 IPC。校验浏览器会话与开发者工具请求来自所属标签页。给网页及弹窗绑定菜单，使用所属窗口保存图片。
emain-log.ts：将主进程日志写入 Wave 数据目录。
emain-menu.ts：按界面语言刷新操作系统应用菜单及区块菜单。
emain-platform.ts：确定数据目录、配置目录和平台路径。
emain-tabview.ts：创建和索引工作区标签页的 WebContents。按全局设置打开 Wave 界面中的链接。为空白弹窗和表单弹窗保留原生窗口。
emain-util.ts：提供窗口缩放、导航和按键处理。
emain-voice.ts：校验 Wave 页面身份。验证 SenseVoice 缓存后清理旧版 Whisper 权重。启动和取消转写进程。
emain-voice-worker.ts：在独立进程用 sherpa-onnx 和 SenseVoice 解码 PCM 样本。
voice-transcript.ts：限制听写结果为中文与英文。检测偏离时按指定语言重试。用 OpenCC 转换为简体。
voice-transcript.test.ts：验证中英输出、简体转换与识别语言回退。
emain-wavesrv.ts：启动 Wave 后端进程并等待就绪。
emain-web.ts：将网页控制命令转发到对应的 WebContents。
emain-window.ts：创建、索引和恢复工作区窗口。删除标签页时清理对应浏览器。
emain-wsh.ts：连接 Wave 后端。通过系统加密存取密文，向调用端提示钥匙串恢复步骤。
launchsettings.ts：在后端启动前读取窗口启动设置。
preload-webview.ts：转发鼠标侧键导航和网页同步文本提示。
preload.ts：暴露 Wave 页面 IPC，包含浏览器会话初始化与语音转写。
updater.ts：配置应用更新渠道和更新流程。
web-context-menu.ts：根据网页命中信息和编辑权限生成原生菜单。普通区域只提供查看元素。用网页坐标定位并复用开发者工具。
web-context-menu.test.ts：验证选区复制、编辑权限、图片链接、元素定位及关闭后的回调。
web-prompt.ts：在所属 Wave 窗口打开隔离的网页输入框。取消或离开网页时返回空值。
webcdp.ts：通过本机回环地址提供所属浏览器的目标列表、网页连接和浏览器连接。刷新仅重载目标网页。Cookie 命令使用网页的存储分区。
webcdp-tabs.ts：将标签操作映射到浏览器区块。按窗口串行发送输入，保留按下与松开的顺序。切换网页时先重置宿主焦点。
webproxy.ts：将代理设置转换为专用 Web 会话的代理配置。

[PROTOCOL]: Update this header on change, then check AGENTS.md
