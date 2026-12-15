// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 无依赖
 * [OUTPUT]: 导出 diffLines 与 DiffLine 类型
 * [POS]: agentpanel 的行级 diff 算法，只服务 agenttoolcall 的 diff 内容块。LCS 表超过 MaxCells 时退化为"全删再全增"，保证大文件不卡住渲染
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

export type DiffLine = { op: " " | "+" | "-"; text: string };

const MaxCells = 4_000_000;

export function diffLines(oldText: string, newText: string): DiffLine[] {
    const a = oldText ? oldText.split("\n") : [];
    const b = newText ? newText.split("\n") : [];
    let prefix = 0;
    while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) {
        prefix++;
    }
    let suffix = 0;
    while (
        suffix < a.length - prefix &&
        suffix < b.length - prefix &&
        a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
    ) {
        suffix++;
    }
    const midA = a.slice(prefix, a.length - suffix);
    const midB = b.slice(prefix, b.length - suffix);
    const head: DiffLine[] = a.slice(0, prefix).map((text) => ({ op: " ", text }));
    const tail: DiffLine[] = a.slice(a.length - suffix).map((text) => ({ op: " ", text }));
    return [...head, ...diffMiddle(midA, midB), ...tail];
}

function diffMiddle(a: string[], b: string[]): DiffLine[] {
    const n = a.length;
    const m = b.length;
    if (n * m > MaxCells) {
        return [
            ...a.map((text) => ({ op: "-", text }) as DiffLine),
            ...b.map((text) => ({ op: "+", text }) as DiffLine),
        ];
    }
    const width = m + 1;
    const lcs = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
        for (let j = m - 1; j >= 0; j--) {
            lcs[i * width + j] =
                a[i] === b[j]
                    ? lcs[(i + 1) * width + j + 1] + 1
                    : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
        }
    }
    const out: DiffLine[] = [];
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
        if (a[i] === b[j]) {
            out.push({ op: " ", text: a[i] });
            i++;
            j++;
        } else if (lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) {
            out.push({ op: "-", text: a[i++] });
        } else {
            out.push({ op: "+", text: b[j++] });
        }
    }
    while (i < n) {
        out.push({ op: "-", text: a[i++] });
    }
    while (j < m) {
        out.push({ op: "+", text: b[j++] });
    }
    return out;
}

// Keeps changed lines plus `context` unchanged lines around them; null marks an elided gap.
export function trimDiffContext(lines: DiffLine[], context: number): (DiffLine | null)[] {
    const keep = new Array<boolean>(lines.length).fill(false);
    lines.forEach((line, idx) => {
        if (line.op === " ") {
            return;
        }
        for (let k = Math.max(0, idx - context); k <= Math.min(lines.length - 1, idx + context); k++) {
            keep[k] = true;
        }
    });
    const out: (DiffLine | null)[] = [];
    lines.forEach((line, idx) => {
        if (keep[idx]) {
            out.push(line);
        } else if (out.length > 0 && out[out.length - 1] != null) {
            out.push(null);
        }
    });
    return out;
}
