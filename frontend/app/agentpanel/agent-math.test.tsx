// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 使用 Agent 公式转换和 Streamdown 的默认 KaTeX 插件。
 * [OUTPUT]: 验证表格、标题、独立公式和原文保护。
 * [POS]: 检查最终数学标记和流式输入边界。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

import { renderToStaticMarkup } from "react-dom/server";
import { Streamdown } from "streamdown";
import { describe, expect, it } from "vitest";
import { normalizeAgentMath } from "./agent-math";

function render(text: string) {
    return renderToStaticMarkup(<Streamdown mode="static">{normalizeAgentMath(text)}</Streamdown>);
}

describe("Agent Markdown 数学公式", () => {
    it("在标题和表格中渲染行内公式", () => {
        const html = render(String.raw`### 逐个枚举 \(a=5,\dots,13\)

| \(a\) | \(\frac pq=\frac5{23}-\frac1a\) |
| --- | --- |
| 5 | \(\frac2{115}\) |
| 6 | $\frac7{138}$ |`);
        expect(html).toContain("<table");
        expect(html.match(/class="katex"/g)).toHaveLength(5);
        expect(html).toContain("<mfrac>");
        expect(html).not.toContain("katex-error");
    });

    it("渲染多行公式和同一行中的独立公式", () => {
        const html = render(String.raw`例如：\[\frac1b+\frac1c=\frac7{138}\]检查正因数

\[
\begin{aligned}
a &= 6 \\
b &= 23
\end{aligned}
\]`);
        expect(html.match(/class="katex-display"/g)).toHaveLength(2);
        expect(html).toContain("<mtable");
        expect(html).not.toContain("katex-error");
    });

    it("保留代码、原生公式、金额、转义和未闭合的输入", () => {
        for (const text of [
            "`\\(x\\)`",
            "```tex\n\\[x\\]\n```",
            "~~~\n$x$\n~~~",
            "$$x$$",
            "$$\nx\n$$",
            "$5 到 $10",
            "USD $12.30 and $18.20",
            "\\$x\\$",
            "\\\\(x\\\\)",
            "\\(x",
            "\\[x",
            "$x",
        ]) {
            expect(normalizeAgentMath(text)).toBe(text);
        }
    });
});
