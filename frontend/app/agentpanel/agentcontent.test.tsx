// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 使用 AgentMarkdown 和 WaveStreamdown 首次渲染历史消息。
 * [OUTPUT]: 断言首次提交无需等待异步效果即可测量正文和代码。
 * [POS]: 覆盖虚拟列表重挂载时的历史消息渲染。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { AgentMarkdown } from "./agentcontent";

vi.mock("./agent-model", () => ({ AgentModel: { getInstance: () => ({ getSessionCwd: () => "/tmp" }) } }));
vi.mock("./agent-fileopen", () => ({ absolutizeMarkdownLinks: (text: string) => text, looksLikeFilePath: () => false }));
vi.mock("@/app/store/global", () => ({ openLink: vi.fn() }));
vi.mock("@/app/element/copybutton", () => ({ CopyButton: () => null }));
vi.mock("@/app/element/iconbutton", () => ({ IconButton: () => null }));
vi.mock("@/app/element/mermaiddiagram", () => ({ MermaidDiagram: () => null }));
vi.mock("@/util/util", () => ({ cn: (...args: string[]) => args.join(" "), useAtomValueSafe: () => null }));

it("历史消息首次渲染即包含可见正文、表格和待高亮代码", () => {
    const text = "历史正文\n\n| 列名 |\n| --- |\n| 数据 |\n\n```python\nprint(42)\n```";
    const html = renderToStaticMarkup(<AgentMarkdown text={text} />);
    expect(html).toContain("历史正文");
    expect(html).toContain("<table");
    expect(html).toContain("print(42)");
    expect(html).not.toContain("text-transparent");
});
