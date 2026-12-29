# wcore/
> L2 | [项目地图](../../CLAUDE.md)

- badge.go 定义徽标更新。
- block.go 创建区块并维护所属标签页。每个 Wave 标签页只能创建一个浏览器。
- layout.go 将布局定义转换为区块和布局队列。初始布局的浏览器使用用户主页配置。
- wcore.go 初始化客户端及首个工作区。
- window.go 连接窗口与工作区。
- workspace.go 删除标签页时关闭所属 Agent。为首个标签页应用初始布局，为后续标签页应用启动器布局。
- workspace_test.go 用独立数据库验证工作区操作。

[PROTOCOL]: Update this header on change, then check AGENTS.md
