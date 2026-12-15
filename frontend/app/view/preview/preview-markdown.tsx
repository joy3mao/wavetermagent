// Copyright 2025, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 读取 Files 模型中的文件内容、路径和字体设置。
// [OUTPUT]: 提供 MarkdownPreview 文件预览。
// [POS]: 复用 Markdown 渲染器，在文件正文中设置表格网格线。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import { globalStore } from "@/app/store/jotaiStore";
import { Markdown } from "@/element/markdown";
import { getOverrideConfigAtom } from "@/store/global";
import { useAtomValue } from "jotai";
import { useEffect, useMemo } from "react";
import type { SpecializedViewProps } from "./preview";

function MarkdownPreview({ model }: SpecializedViewProps) {
    useEffect(() => {
        model.refreshCallback = () => {
            globalStore.set(model.refreshVersion, (v) => v + 1);
        };
        return () => {
            model.refreshCallback = null;
        };
    }, []);
    const connName = useAtomValue(model.connection);
    const fileInfo = useAtomValue(model.statFile);
    const fontSizeOverride = useAtomValue(getOverrideConfigAtom(model.blockId, "markdown:fontsize"));
    const fixedFontSizeOverride = useAtomValue(getOverrideConfigAtom(model.blockId, "markdown:fixedfontsize"));
    const resolveOpts: MarkdownResolveOpts = useMemo<MarkdownResolveOpts>(() => {
        return {
            connName: connName,
            baseDir: fileInfo.dir,
        };
    }, [connName, fileInfo.dir]);
    return (
        <div className="flex flex-row h-full overflow-auto items-start justify-start">
            <Markdown
                textAtom={model.fileContent}
                showTocAtom={model.markdownShowToc}
                resolveOpts={resolveOpts}
                fontSizeOverride={fontSizeOverride}
                fixedFontSizeOverride={fixedFontSizeOverride}
                contentClassName="pt-[5px] pr-[15px] pb-[10px] pl-[15px] [&_table]:border-collapse [&_:is(th,td)]:border [&_:is(th,td)]:border-secondary/50 [&_:is(th,td)]:px-2 [&_:is(th,td)]:py-1"
            />
        </div>
    );
}

export { MarkdownPreview };
