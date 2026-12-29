# pkg/acp/

> L2 | 父级: /CLAUDE.md

Agent Client Protocol 的 client 端实现。wavesrv 用它启动 agent 子进程，并在 stdio 上用 JSON-RPC 2.0 与 agent 对话。

依赖方向：`wshserver → acp → wps`。acp 不依赖 wshrpc，因此事件数据类型 `AcpEvent` 定义在本包，`wps` 只持有事件名常量。

数据流：主动断开连接时等待驱动子进程退出。标签页删除时关闭该标签页的全部连接。前端经 `Acp*Command` RPC 进入 `wshserver`，`wshserver` 调用 `Connection`；agent 的输出经 `wps.Event_AcpUpdate`（scope 是 connId）回到前端。

驱动：`Connection` 通过 `agentDriver` 接口与 agent 对话。`Conn` 是真正的 ACP 对等端；`claudeDriver` 驱动本机的 Claude Code CLI，把它的 stream-json 协议翻译成 ACP 的方法与 `session/update`；`codexDriver` 用同一个 `Conn` 驱动本机的 `codex app-server`，把它的 app-server JSON-RPC 翻译成 ACP。三者之上的 `Connection`、RPC 与前端完全相同。agent 配置的 `type` 字段（acp/claude/codex）选择驱动。

工作区同步：Claude 的 system/init 与 Codex 的 thread/settings/updated 通过 session_info_update 上报当前会话目录。

透传原则：前端到 agent 的请求走通用的 `AcpCallCommand`，agent 到前端的 `session/update` 以原始 JSON 转发。协议新增方法或新增 update 类型时，本包不需要改动。

## 成员清单

acptypes.go: 协议词汇表。方法名、停止原因、错误码常量；JSON-RPC 信封；后端自己要解析的请求响应结构。`RpcError.Error()` 把错误码写进文本，前端据此识别 auth_required。
acpconn.go: 传输层 `Conn`。一行一条 JSON；响应按 id 配对；通知同步分发，请求异步处理。`Close` 先关 stdin，2 秒后强杀。
acpmanager.go: 工作区删除时锁定所属标签页的新连接，并等待已有进程退出。 `connectionManager` 单例、`agentDriver` 接口与 `Connection`。按 agent 类型选择驱动，执行 initialize 握手并声明 client 能力；把权限与 elicitation 请求挂起，等待 `RespondRequest`；会话取消时把挂起请求以 cancelled 收尾。
acpfs.go: client 文件能力，`fs/read_text_file` 与 `fs/write_text_file`。
acpterminal.go: client 终端能力，`terminal/*` 五个方法与输出截断。
acpenv.go: 进程环境。从登录交互 shell 解析一次 `PATH`，用于查找 agent 可执行文件并注入子进程。还提供启用规则 `AgentEnabled`（显式设置优先；未设置时启用，Claude 原生驱动则取决于 CLI 是否已安装）与安装检测 `CommandExists`。
acpproc_unix.go / acpproc_windows.go: 进程树控制。unix 下 agent 自成进程组，关闭时整组结束，`npx` 这类包装器与真正的 agent 一起退出。
claudedriver.go: Claude 原生驱动。每个会话一个 `claude` 进程；控制协议握手、流式增量去重、`can_use_tool` 权限往返、AskUserQuestion 转 elicitation；权限模式五种（Ask、Accept Edits、Plan、Auto、Bypass Permissions，走 `set_permission_mode`；CLI 报告了模型且无一支持 auto 时不列 Auto）；模型（`set_model`）与思考强度（`apply_flag_settings` 的 `effortLevel`）以配置项呈现并联动；上下文用量取自 `get_context_usage`；CLI 在两轮之间退出时用 `--resume` 透明恢复。
codexdriver.go: Codex 原生驱动。用通用 `Conn` 与本机 `codex app-server` 进行 JSON-RPC 2.0 握手，将流式事件与审批转换为 ACP。MCP 调用保留参数、返回结果和错误，实时事件与历史回放共用转换。提示在匹配的 Codex 回合结束后返回；取消使用真实的回合 ID。关闭单个会话保留 app-server 进程。未登录时用 `account/read` 立即判定并报错（登出的 app-server 会让 `model/list` 永远不返回，只给加载状态没有任何报错）；`error` 通知转成面板 notice，不可重试或 unauthorized 的错误同时结束回合，让报错落到前端。
codexerrors.go: 限制 Codex 控制请求等待时间。子进程退出时附上 stderr 尾部。
claudelimits.go: 读取 Claude Code 的订阅额度报告并接收额度事件。把会话周期、每周和专项额度发给面板。
codexlimits.go: 查询 Codex 主额度窗口和余额。将账户增量合并到连接快照。查询和通知独立于会话。
codexdriver_test.go: 验证 Codex 默认权限、账户额度、MCP 调用详情和会话协议转换。
codexoptions.go: 将权限档位映射到 Codex 线程设置。读取工作目录的技能并生成斜杠命令。将技能路径随提示提交给 Codex。
codexelicitation.go: 将 Codex 的用户选择、MCP 表单与链接提示、单轮权限审批转成面板可答复的请求。
codexsession.go: Codex 新线程以 Full Access 启动。历史列表优先查询 Codex 本地索引。空索引或旧协议使用普通查询。此层负责恢复、历史回放与删除（通过 `thread/delete`）。使用线程返回的工作目录，通过 `model/list` 提供模型与思考强度，从 `thread/tokenUsage/updated` 更新上下文用量。斜杠命令与普通提示一起经过会话队列。协作模式从 `collaborationMode/list` 读取，并随下一轮 `turn/start` 提交。另一个 Codex 进程持有写入权时用 `thread/read` 读取历史，重试加载时重新申请写入权。`model/list` 与 `collaborationMode/list` 带超时：app-server 不答时先复查登录状态再给出可操作的报错。
claudetranslate.go: Claude 原生驱动的纯翻译层。工具调用转 ACP `tool_call`（含 diff 与位置）、提示内容转 Claude 内容块、`~/.claude/projects` 下会话记录的列出（可跨全部项目。列表复用目录项元数据，仅读日志首尾）、回放与删除（连同旁边的子 agent 记录目录；会话 ID 先校验，因为它会成为路径的一部分）。实时流与历史回放共用它。
claude_test.go: 假 `claude` CLI 驱动的整轮测试，以及翻译与会话记录的单元测试。
acp_test.go: 集成测试。测试二进制自身充当假 agent，覆盖握手、会话、流式通知、文件、终端、权限。

[PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
