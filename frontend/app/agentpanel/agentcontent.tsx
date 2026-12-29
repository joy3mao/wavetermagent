// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 依赖 normalizeAgentMath 统一公式分隔符和 WaveStreamdown 渲染 Markdown；依赖 ./agent-fileopen 解析并打开本地路径；依赖 AgentModel 取会话 cwd
 * [OUTPUT]: 导出 AgentMarkdown、ContentBlockView、ContentBlocks、blocksToText、FilePathLink
 * [POS]: agentpanel 的内容块渲染层。历史消息和工具详情默认同步渲染。仅生成中的内容启用流式解析；它是文本、图片、音频、资源五种块的唯一渲染点
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

import { WaveStreamdown } from "@/app/element/streamdown";
import { openLink } from "@/app/store/global";
import { cn, fireAndForget } from "@/util/util";
import { memo, useCallback, useMemo, useState } from "react";
import type { AcpContentBlock } from "./acptypes";
import {
    absolutizeMarkdownLinks,
    localFileUrl,
    looksLikeFilePath,
    openPathInWave,
    resolveLocalPath,
} from "./agent-fileopen";
import { normalizeAgentMath } from "./agent-math";
import { AgentModel } from "./agent-model";

function openPath(path: string) {
    fireAndForget(async () => {
        await openPathInWave(path, AgentModel.getInstance().getSessionCwd());
    });
}

function resolveImageSrc(src: string): string {
    if (!src.startsWith("/")) {
        return src;
    }
    return localFileUrl(decodeURI(src));
}

type AgentMarkdownProps = { text: string; streaming?: boolean; className?: string };

export const AgentMarkdown = memo(({ text, streaming = false, className }: AgentMarkdownProps) => {
    const cwd = AgentModel.getInstance().getSessionCwd();
    const prepared = useMemo(() => normalizeAgentMath(absolutizeMarkdownLinks(text, cwd)), [text, cwd]);
    return (
        <WaveStreamdown
            text={prepared}
            parseIncompleteMarkdown={streaming}
            className={cn("[&_.katex-display]:overflow-x-auto [&_.katex-display]:py-1", className)}
            isPathLike={looksLikeFilePath}
            onOpenPath={openPath}
            resolveImageSrc={resolveImageSrc}
        />
    );
});
AgentMarkdown.displayName = "AgentMarkdown";

type FilePathLinkProps = { path: string; line?: number; label?: string; className?: string };

export const FilePathLink = memo(({ path, line, label, className }: FilePathLinkProps) => {
    const [missing, setMissing] = useState(false);
    const handleClick = useCallback(
        (e: React.MouseEvent) => {
            e.stopPropagation();
            fireAndForget(async () => {
                const opened = await openPathInWave(path, AgentModel.getInstance().getSessionCwd());
                setMissing(!opened);
            });
        },
        [path]
    );
    return (
        <button
            type="button"
            onClick={handleClick}
            title={missing ? "File not found" : "Open in Wave"}
            className={cn(
                "font-mono text-[12px] text-left break-all cursor-pointer bg-transparent border-0 p-0 hover:underline",
                missing ? "text-red-400 line-through" : "text-accent",
                className
            )}
        >
            <i className="fa fa-file-lines mr-1 text-[10px] opacity-70" />
            {label ?? path}
            {line != null && <span className="opacity-70">:{line}</span>}
        </button>
    );
});
FilePathLink.displayName = "FilePathLink";

function ResourceLinkView({ block }: { block: Extract<AcpContentBlock, { type: "resource_link" }> }) {
    const localPath = resolveLocalPath(block.uri, AgentModel.getInstance().getSessionCwd());
    const isLocal = block.uri.startsWith("file://") || block.uri.startsWith("/");
    if (isLocal && localPath != null) {
        return (
            <div className="my-1" title={block.description}>
                <FilePathLink path={localPath} label={block.title ?? block.name ?? localPath} />
            </div>
        );
    }
    return (
        <div className="my-1">
            <a
                className="text-accent hover:underline cursor-pointer text-[12px]"
                title={block.description}
                onClick={() => openLink(block.uri)}
            >
                <i className="fa fa-link mr-1 text-[10px] opacity-70" />
                {block.title ?? block.name ?? block.uri}
            </a>
        </div>
    );
}

function EmbeddedResourceView({ block }: { block: Extract<AcpContentBlock, { type: "resource" }> }) {
    const res = block.resource;
    const [open, setOpen] = useState(false);
    const localPath = resolveLocalPath(res.uri, AgentModel.getInstance().getSessionCwd());
    if (res.blob != null && res.mimeType?.startsWith("image/")) {
        return <img className="max-w-full rounded my-2" src={`data:${res.mimeType};base64,${res.blob}`} />;
    }
    const lang = res.uri?.match(/\.(\w+)$/)?.[1] ?? "text";
    const isMarkdown = res.mimeType === "text/markdown" || lang === "md";
    return (
        <div className="my-1 border border-zinc-700 rounded">
            <div className="flex items-center gap-2 px-2 py-1 text-[12px]">
                <button
                    type="button"
                    className="cursor-pointer text-secondary hover:text-primary bg-transparent border-0 p-0"
                    onClick={() => setOpen(!open)}
                >
                    <i className={cn("fa text-[10px] w-3", open ? "fa-chevron-down" : "fa-chevron-right")} />
                </button>
                {localPath != null ? (
                    <FilePathLink path={localPath} />
                ) : (
                    <span className="font-mono break-all">{res.uri}</span>
                )}
            </div>
            {open && res.text != null && (
                <div className="px-2 pb-1 border-t border-zinc-700 max-h-80 overflow-auto">
                    <AgentMarkdown text={isMarkdown ? res.text : "```" + lang + "\n" + res.text + "\n```"} />
                </div>
            )}
            {open && res.text == null && <div className="px-2 pb-1 text-[12px] text-muted">binary content</div>}
        </div>
    );
}

type ContentBlockViewProps = { block: AcpContentBlock; streaming?: boolean; plainText?: boolean };

export const ContentBlockView = memo(({ block, streaming, plainText }: ContentBlockViewProps) => {
    switch (block.type) {
        case "text":
            if (plainText) {
                return <div className="whitespace-pre-wrap break-words">{block.text}</div>;
            }
            return <AgentMarkdown text={block.text} streaming={streaming} />;
        case "image":
            return (
                <img className="max-w-full max-h-96 rounded my-2" src={`data:${block.mimeType};base64,${block.data}`} />
            );
        case "audio":
            return <audio className="my-2 max-w-full" controls src={`data:${block.mimeType};base64,${block.data}`} />;
        case "resource_link":
            return <ResourceLinkView block={block} />;
        case "resource":
            return <EmbeddedResourceView block={block} />;
    }
    return null;
});
ContentBlockView.displayName = "ContentBlockView";

// The text a copy should produce: prose as it reads, everything else as a link or a label,
// since an image or an audio clip has nothing useful to paste.
export function blocksToText(blocks: AcpContentBlock[]): string {
    const parts: string[] = [];
    for (const block of blocks ?? []) {
        switch (block.type) {
            case "text":
                if (block.text?.trim()) {
                    parts.push(block.text);
                }
                break;
            case "resource_link":
                parts.push(block.title ?? block.name ?? block.uri);
                break;
            case "resource":
                parts.push(block.resource.uri);
                break;
            case "image":
                parts.push(`[image${block.uri ? ": " + block.uri : ""}]`);
                break;
            case "audio":
                parts.push("[audio]");
                break;
        }
    }
    return parts.join("\n\n");
}

type ContentBlocksProps = { blocks: AcpContentBlock[]; streaming?: boolean; plainText?: boolean };

export const ContentBlocks = memo(({ blocks, streaming, plainText }: ContentBlocksProps) => {
    return (
        <>
            {blocks.map((block, idx) => (
                <ContentBlockView
                    key={idx}
                    block={block}
                    plainText={plainText}
                    streaming={streaming && idx === blocks.length - 1}
                />
            ))}
        </>
    );
});
ContentBlocks.displayName = "ContentBlocks";
