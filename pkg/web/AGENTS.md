# web/

> L2 | 父级 [CLAUDE.md](../../CLAUDE.md)

- `web.go` 注册 HTTP 路由。SSH 文件预览通过 SFTP 提供 HTTP Range 响应。
- `ws.go` 建立前端 WebSocket 通道。
- `webvdomproto.go` 通过 HTTP 提供 Web VDOM 数据。
- `sse/ssehandler.go` 发送 SSE 事件。
- `webcmd/webcmd.go` 解析并分派 Web 命令。

[PROTOCOL]: Update this header on change, then check AGENTS.md
