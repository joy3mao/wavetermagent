// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 接收 Agent 输出的 Markdown 原文。
 * [OUTPUT]: normalizeAgentMath 将配对的公式转为 Streamdown 的双美元符号语法。
 * [POS]: 在 Markdown 消耗反斜杠前识别公式。保留代码、金额和未完成的输入。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

// 按出现顺序跳过代码、转义符和已有公式，避免在同一段中重复转换。
const tokens = new RegExp(
    [
        /^ {0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\1[ \t]*$|(?![\s\S]))|(`+)[^`]*?\2/,
        /\\\\|\\\$/,
        /\$\$[\s\S]*?(?:\$\$|(?![\s\S]))/,
        /\\\(([^\n`]*?)\\\)/,
        /\\\[([\s\S]*?)\\\]/,
        /\$(?![\s$])((?:\\\$|[^$\n`])+?)(?<!\s)\$(?![\d$])/,
    ]
        .map((pattern) => pattern.source)
        .join("|"),
    "gm"
);

export function normalizeAgentMath(text: string): string {
    if (!text || !/\\[([]|\$/.test(text)) return text;
    return text.replace(tokens, (match, _fence, _ticks, inline, display, dollar, offset) => {
        if (display != null) {
            const line = text.slice(text.lastIndexOf("\n", offset) + 1, offset);
            if (line.includes("|")) return `$$\\displaystyle ${display.trim()}$$`;
            const before = line.trim() ? "\n" : "";
            const after = text[offset + match.length] && text[offset + match.length] !== "\n" ? "\n" : "";
            return `${before}$$\n${display.trim()}\n$$${after}`;
        }
        const formula = inline ?? dollar;
        return formula?.trim() ? `$$${formula.trim()}$$` : match;
    });
}
