# wconfig/

> L2 | 父级 [CLAUDE.md](../../CLAUDE.md)

- `settingsconfig.go` 声明设置类型并合并用户与默认配置。为首个标签页读取已保存的全局 CDP 和代理默认值。主页由 `web:defaulturl` 指定。
- `filewatcher.go` 监听配置文件并刷新配置快照。
- `metaconsts.go` 存放从配置类型生成的设置键。
- `defaultconfig/` 提供内置配置。浏览器的默认主页为空白页。

[PROTOCOL]: Update this header on change, then check AGENTS.md
