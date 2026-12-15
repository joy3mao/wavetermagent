# preview/

> L2 | 父级 [CLAUDE.md](../../../../CLAUDE.md)

- `preview-model.tsx` 管理文件路径、连接与导航。允许选择无 wsh 的 SSH 连接。
- `preview.tsx` 选择预览类型。SSH 路径补全由桌面 SFTP 服务提供。
- `previewenv.ts` 声明 Files 使用的 RPC 和界面接口。
- `preview-directory.tsx` 渲染目录与文件操作菜单。
- `preview-directory-utils.tsx` 执行目录菜单及文件剪贴板操作。
- `preview-directory-utils.test.ts` 验证文件剪贴板及批量操作。
- `directorypreview.scss` 定义目录布局和选择样式。
- `entry-manager.tsx` 管理目录条目的排序和筛选。
- `preview-edit.tsx` 提供文本编辑器和保存操作。
- `preview-markdown.tsx` 渲染 Markdown 预览，以文档目录解析图片路径，为表格添加网格线。
- `preview-markdown.test.ts` 验证中文路径和百分号编码。
- `preview-streaming.tsx` 通过文件流地址渲染媒体。
- `preview-error-overlay.tsx` 渲染文件错误与重试操作。
- `csvview.tsx` 渲染 CSV 表格预览。
- `csvview.scss` 定义 CSV 表格样式。

[PROTOCOL]: Update this header on change, then check AGENTS.md
