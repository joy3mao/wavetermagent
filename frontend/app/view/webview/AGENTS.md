# webview/

> L2 | 父级 [CLAUDE.md](../../../../CLAUDE.md)

- `webview.tsx` 把标签栏挂在区块标题行。当前标签的导航和地址栏位于下一行。已加载的网页保留各自的 WebView。区块元数据保存标签 URL 和当前标签。专用 CDP 接口可以新建、激活和关闭标签。加号打开空白页，聚焦地址栏。重复打开相同 URL 时切回已有标签。共享专用会话及 Browser 代理。仅地址栏输入可触发搜索。按宽度缩放。主框架失败仅在对应标签显示可重试、可关闭的提示条。最后一个网页标签关闭时关闭浏览器区块。
- `webviewenv.ts` 声明 Web 区块所需的环境接口。
- `webviewzoom.ts` 监听区块尺寸与页面加载。对单个文档应用缩放。
- `webviewfocus.ts` 在 Wave 界面与网页之间传递焦点。
- `webview.scss` 定义导航栏、书签与页面样式。
- `webview.test.tsx` 验证网页预览占位组件。

[PROTOCOL]: Update this header on change, then check AGENTS.md
