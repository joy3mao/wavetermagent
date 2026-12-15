# webview/

> L2 | 父级 [CLAUDE.md](../../../../CLAUDE.md)

- `webview.tsx` 渲染 Web 区块。共享专用会话及 Browser 代理。仅地址栏输入可触发搜索。按宽度缩放。仅主框架加载失败时显示整页错误。
- `webviewenv.ts` 声明 Web 区块所需的环境接口。
- `webviewzoom.ts` 监听区块尺寸与页面加载。对单个文档应用缩放。
- `webviewfocus.ts` 在 Wave 界面与网页之间传递焦点。
- `webview.scss` 定义导航栏、书签与页面样式。
- `webview.test.tsx` 验证网页预览占位组件。

[PROTOCOL]: Update this header on change, then check AGENTS.md
