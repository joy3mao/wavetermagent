// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 依赖 mermaid（动态 import，首次渲染时加载）
 * [OUTPUT]: 导出 MermaidDiagram 组件
 * [POS]: element 层的流式安全 mermaid 渲染器。streamdown.tsx 用它渲染 mermaid 代码块；图表文本不合法时回退显示源码，因此可以承受流式输出中的半截图表
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import { useEffect, useId, useState } from "react";

let mermaidPromise: Promise<any> = null;

function loadMermaid(): Promise<any> {
    if (mermaidPromise == null) {
        mermaidPromise = import("mermaid").then((mod) => {
            mod.default.initialize({ startOnLoad: false, theme: "dark", securityLevel: "strict" });
            return mod.default;
        });
    }
    return mermaidPromise;
}

export function MermaidDiagram({ chart }: { chart: string }) {
    const [svg, setSvg] = useState<string>(null);
    const renderId = "mermaid-" + useId().replace(/[^a-zA-Z0-9]/g, "");

    useEffect(() => {
        let disposed = false;
        const text = chart.replace(/\r\n?/g, "\n").trim();
        const render = async () => {
            const mermaid = await loadMermaid();
            // parse first: render() injects an error graphic into the document on invalid input
            const valid = await mermaid.parse(text, { suppressErrors: true });
            if (!valid) {
                return null;
            }
            const result = await mermaid.render(renderId, text);
            return result.svg as string;
        };
        render()
            .catch(() => null)
            .then((rendered) => {
                if (!disposed) {
                    setSvg(rendered);
                }
            });
        return () => {
            disposed = true;
        };
    }, [chart, renderId]);

    if (svg == null) {
        return (
            <pre className="my-4 px-4 py-2 rounded-lg bg-black overflow-x-auto font-mono text-[12px] text-secondary">
                {chart}
            </pre>
        );
    }
    return (
        <div
            className="my-4 p-3 rounded-lg bg-black/40 overflow-x-auto [&_svg]:max-w-full [&_svg]:h-auto"
            dangerouslySetInnerHTML={{ __html: svg }}
        />
    );
}
