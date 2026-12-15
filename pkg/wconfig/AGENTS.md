# wconfig/

> L2 | 父级 [CLAUDE.md](../../CLAUDE.md)

- `settingsconfig.go` 声明设置类型并合并用户与默认配置。Browser 请求头、响应头和 CDP 按全局设置保存。
- `filewatcher.go` 监听配置文件并刷新配置快照。
- `metaconsts.go` 存放从配置类型生成的设置键。
- `defaultconfig/` 提供内置配置。CDP 端口默认使用 9222。

[PROTOCOL]: Update this header on change, then check AGENTS.md
