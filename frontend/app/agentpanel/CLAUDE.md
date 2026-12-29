# frontend/app/agentpanel/

> L2 | 父级: /CLAUDE.md

工作区右侧的 agent 面板。它是 ACP client 的界面：选择 agent、驱动会话、渲染 agent 的全部输出。它取代了原来的 Wave AI 面板，沿用同一个布局槽位与 `"waveai"` 焦点类型。

状态单向流动：`wps "acp:update" 事件 → AgentModel.handleEvent → acp-reducer（纯函数）→ sessionAtom → 组件`。组件不直接调用 RPC，只调用 `AgentModel` 的方法。

启动时按标签页恢复上次的 Agent、会话和工作区。记录缺失、Agent 不可用或恢复失败时，使用首个可用 Agent 和默认工作区。手动停止或删除当前会话时清除记录。进程退出保留记录。

预加载：面板可见或切换 Agent 时，`AgentModel.warmUp` 初始化会话。`ensureSession` 让预加载与随后发出的提示共用同一次会话创建。手动停止 agent 不会触发再次预加载。启用其他 agent 保留当前选择；切换或禁用当前 agent 时清空旧会话、分页游标及选项，并丢弃旧连接的迟到响应。

启用状态：agent 是否可用由后端判定（`AcpAgentStatusCommand`）：配置里的 `enabled` 优先；未设置时默认启用，但 Claude Code 原生驱动只有本机装了 CLI 才启用。关闭的 agent 在选择框里置灰不可选，也不会被预加载；后端在连接时同样拒绝。

工作区：新会话从选定的工作区开始（`AgentModel.newSessionIn` 先校验目录存在），面板使用驱动返回的实际目录；打开历史会话时工作区自动切到该会话的目录。预加载使用当前工作区，未选过时取聚焦终端的目录，再退到家目录。

会话创建的时序：agent 会在 `session/new` 返回的同时发出更新（例如命令列表），此时面板还不知道会话 ID。`AgentModel.createSession` 在调用期间缓冲这些事件，拿到 ID 后重放。

重开会话：agent 对它已持有的会话不一定重发命令列表与用量，所以面板为每个会话记住这两项以及模式、配置项（`sessionMemos`），重开时先用记住的值打底，agent 的更新再覆盖；从未见过的会话用该 agent 最近一次的命令列表打底。接收历史事件时直接合并时间线，工具补丁按 ID 定位。加载成功后一次发布历史时间线；Codex 的只读会话可在输入区重试加载。`sessionEpoch` 让尚未返回的 `session/new`（通常是预加载）发现自己已被用户选中的会话取代，从而不去抢占面板。

时间线模型：一个会话是 `TimelineItem` 的有序列表（user、assistant、thought、tool、notice）。渲染前 `groupTimeline` 把连续的 thought 与 tool 合成一个 work 组，这就是可折叠的"工具循环"。

路径约定：agent 给出的路径在 `agent-fileopen` 统一成绝对路径；markdown 交给渲染器之前先把本地链接绝对化，因为渲染器的 URL 净化会拦截 `file://` 与相对路径。

## 成员清单

acptypes.ts: ACP 协议对象类型与面板的 `TimelineItem`、`SessionState`。字段名与协议逐字一致。 Codex 额度类型供连接状态使用。
acp-reducer.ts: 纯函数。`applySessionUpdate` 折叠全部 `session/update` 类型；`tool_call_update` 按补丁合并，null 与缺省表示不变；`groupTimeline` 生成渲染分组。
agent-session-storage.ts: 以 Wave 标签页 ID 为键。仅在 localStorage 保存 Agent ID、会话 ID 和目录。
agent-model.ts: 首次初始化时恢复会话。从会话元数据或 TinyClaw 的 /cd 回执同步当前工作区。 `AgentModel` 单例，唯一状态源。切换时等待旧进程退出，再启动新连接。负责连接、会话的新建与重开、原生 Agent 会话就绪后预取历史首页、提示轮次与等待队列、输入历史（关闭 agent 即清空）、清屏、取消、权限应答、模式与配置项、附件。Codex 和 Claude Code 的账户额度归连接，切换会话保留。
agent-model.test.ts: 覆盖标签页隔离、启动恢复、失败回退和切换竞态。等待队列的回归测试（环境模块全部 mock）：loop 中发出的消息排队、回合结束后按旧到新逐条提交、提交未成功时保留在队首、离开会话时清空。
agent-fileopen.ts: 路径解析与"在 Wave 预览块中打开"。`withWorkingDir` 让新开的终端与文件浏览器落在会话目录；启动器与侧边栏小组件在创建块前调用它。
agent-focus-utils.ts: 判定焦点与选区是否在面板内，`focusManager` 依赖它。
linediff.ts: 行级 LCS diff 与上下文裁剪，只服务工具调用的 diff 内容块。
agentpanel.tsx: 根组件 `AgentPanel`。焦点捕获、文件拖放、右键菜单（清屏、停止进程）、子区域编排。错误条（`ErrorStrip`）可手动关闭：RPC 超时这类错误不会被后续动作顶掉。
agentheader.tsx: 头部。agent 选择菜单每项显示与头部一致的图标，支持键盘导航；其余入口包括新建会话（展开工作区选择）、历史会话（删除需二次确认，因为不可恢复）、清屏（只清时间线，会话上下文不动）、电源按钮（已连接时停止进程，未连接时启动）。不提供登出：登出清的是 agent 自己的凭据，会波及面板之外的同一账号。
agenticon.tsx: agent 图标的唯一渲染点。Claude Code（原生驱动，或配置 `display:icon` 为 `claude`）用 Claude 的标志形状，其余用配置的 Font Awesome 图标；空白配置下 Codex 用星光图标，其他 agent 用机器人图标。颜色优先用 agents.json 的 `display:iconcolor`，未配置时按 agent ID 的顺序分配；菜单、标题和欢迎页共用。
agentworkspace.tsx: 工作区界面。工作区即会话的工作目录。`WorkspaceBar` 常驻显示当前工作区；`WorkspacePicker` 列出当前目录、聚焦终端的目录、历史会话用过的目录并接受手输路径（边输入边列出磁盘上匹配的子目录，方向键选择、回车采用；不用 Tab，它被上层拦截去切换焦点），选定后才开始新会话。
agentinfo.tsx: 头部下方的只读信息面板：agent 身份与版本、启动命令、连接状态、会话 ID 与目录、当前模式、声明的能力、登录方式、命令列表。
agentmessages.tsx: 时间线双向虚拟滚动。仅挂载视口与前后缓冲区。屏外行用上下内边距占位。可见行按文档流排列，卡片折叠时同步重排。贴底时面板在绘制前对齐底部。向上翻页时虚拟列表保留阅读位置。用户索引列表也按视口挂载。首次仅向虚拟列表提供最近 40 个时间线分组，向上接近页首时追加前一页。跨页定位直接纳入目标分组。跳到最新后随内容实测高度继续贴底，用户滚动时解除锁定。切换会话重建测量缓存。消息区左侧居中显示五个定位点，用户气泡靠右，气泡内文字左对齐，悬浮列表中的摘要左对齐，长文本在右侧省略，按消息 ID 滚动。 时间线视图，含 `WorkGroup` 折叠、贴底滚动、跳到开头与跳到最新的悬浮按钮（跳到最新会恢复跟随输出）。每轮完成后，悬停该轮最后一条助手消息即可复制。工具和通知不影响轮次边界。
agent-math.ts: 在 Markdown 解析前统一公式分隔符。跳过代码和原生双美元符号公式。
agent-math.test.tsx: 用 Streamdown 和 KaTeX 验证标题、表格、独立公式与原文保护。
agentcontent.test.tsx: 验证历史消息首次渲染就包含正文、表格和可见代码。
agentcontent.tsx: 仅对生成中的消息使用流式解析。历史消息通过 WaveStreamdown 同步排版，虚拟列表首次测量即包含正文。代码高亮加载期间显示原文。先解析本地链接，再转换公式。五种 `ContentBlock` 的渲染，含 markdown、mermaid、图片与可点击的文件链接；`blocksToText` 把内容块折成可复制的纯文本（图片、音频折成占位标签）。
agenttoolcall.tsx: 工具调用卡片，含 diff、内嵌终端输出、位置链接、原始输入输出。
agentrequests.tsx: 渲染权限请求、elicitation 表单、认证提示与计划条。整组问题按题显示在标签页。切换保留答案。提交或取消应答一次。
agentrequests.test.tsx: 验证多题表单的标签、初始面板和提交按钮。
elicitation-form.ts: 按整组必答题的字段顺序渲染。合并每题的配套文本字段。
elicitation-form.test.ts: 覆盖 ACP 问题分组、必填校验和自定义答案。
agentinput.tsx: 输入框由浏览器按内容增高，达到 200px 后内部滚动。输入框独立于区块样式，底部保留模型选项栏。待发图片按 16×16 像素横向排列，右侧按钮逐张移除。加载失败时显示文件名。附件、斜杠命令补全、发送与停止。补全列表支持 Codex 的 `/$技能`，方向键移动时滚动到当前项。agent 在 loop 中时停止按钮（仅图标）与发送按钮同时显示，此时发出的消息进 `AgentModel` 的等待队列并逐条单行列出（每行带删除按钮 `removeQueuedPrompt`），当前轮结束后按旧到新逐条提交。↑/↓ 在光标处于首/末位时翻阅历史输入。
agentoptions.tsx: 输入框下方的选项栏。三类驱动共用同一套芯片（OptionChip / SelectChip），外观一致，内容随驱动变化。类别用英文，选项名取自驱动。模型与思考强度共用选择器。上下文以 K 显示。Codex 和 Claude Code 的额度条用黄、蓝填充已用比例。文字显示剩余比例，悬停显示重置时间。
agentvoice.tsx: 录音与转写状态归录音组件管理。Electron 接收内存中的 PCM；输入框把结果插入当前草稿选区。切换会话取消转写。
agentvoice.test.ts: 验证转写文本替换选区、光标定位及中英文词间空格。
acp-reducer.test.ts: 验证会话更新、时间线分组、行 diff 和以 K 显示的上下文用量。

[PROTOCOL]: Update this header on change, then check AGENTS.md
