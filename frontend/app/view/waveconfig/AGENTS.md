# waveconfig/

> L2 | 父级 [CLAUDE.md](../../../../CLAUDE.md)

- `agentsvisual.tsx` 编辑 Agent 定义。
- `agentsvisual.test.ts` 验证 Agent 设置表单。
- `browserdefaults.tsx` 编辑全局主页、搜索模板、链接打开方式和首个标签页的 CDP 与代理。复用紧凑浏览器表单。
- `secretscontent.tsx` 显示 Secrets 列表和表单。加载失败时提供重试。
- `waveconfig-model.ts` 通过后端 RPC 加载和保存配置。浏览器页保存全局默认配置到 settings.json。
- `waveconfig.tsx` 显示配置导航、编辑器和通用错误。
- `waveconfigenv.ts` 声明配置视图使用的环境接口。

[PROTOCOL]: Update this header on change, then check AGENTS.md

常规页的界面语言选择保存到 `app:uilanguage`。菜单和设置页共享 Wave 自有文案译表。
