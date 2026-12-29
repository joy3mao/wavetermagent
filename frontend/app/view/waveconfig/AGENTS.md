# waveconfig/

> L2 | 父级 [CLAUDE.md](../../../../CLAUDE.md)

- `agentsvisual.tsx` 编辑 Agent 定义。
- `agentsvisual.test.ts` 验证 Agent 设置表单。
- `browsersettingscontent.tsx` 在独立滚动区域编辑 HTTP 请求头、响应头、浏览器代理、CDP 调试开关和端口。
- `secretscontent.tsx` 显示 Secrets 列表和表单。加载失败时提供重试。
- `waveconfig-model.ts` 通过后端 RPC 加载和保存配置。已移除页面的旧入口回退到常规。
- `waveconfig.tsx` 显示配置导航、编辑器和通用错误。
- `waveconfigenv.ts` 声明配置视图使用的环境接口。

[PROTOCOL]: Update this header on change, then check AGENTS.md

常规页的界面语言选择保存到 `app:uilanguage`。菜单和设置页共享 Wave 自有文案译表。
