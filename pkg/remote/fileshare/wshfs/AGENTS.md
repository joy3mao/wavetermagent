# wshfs/

> L2 | 父级 [CLAUDE.md](../../../../CLAUDE.md)

- `wshfs.go` 解析文件 URI。桌面 SSH 文件请求走 SFTP。本地、WSL 和远端 wsh 进程使用文件 RPC。
- `sftp.go` 从桌面 SSH 连接打开 SFTP 会话。文件请求结束时关闭会话。
- `sftp-transfer.go` 流式复制文件。跨端点移动在目标提交后删除源文件。
- `sftp_test.go` 在拒绝套接字转发的 SSH 服务上验证文件请求。

[PROTOCOL]: Update this header on change, then check AGENTS.md
