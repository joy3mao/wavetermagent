// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 依赖 ./agentcontent 渲染内容块与文件链接；依赖 ./linediff 计算行 diff；依赖 AgentModel.terminalOutput 轮询内嵌终端
 * [OUTPUT]: 导出 ToolCallView
 * [POS]: agentpanel 的工具调用渲染层。一个 ACP ToolCall 对应一行可展开卡片：标题、状态、位置、content/diff/terminal 三种内容、原始输入输出
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import { cn } from "@/util/util";
import { memo, useEffect, useMemo, useState } from "react";
import type { AcpToolCall, AcpToolCallContent, AcpToolKind, AcpToolStatus } from "./acptypes";
import { AgentModel } from "./agent-model";
import { ContentBlockView, FilePathLink } from "./agentcontent";
import { diffLines, trimDiffContext } from "./linediff";

const TerminalPollMs = 1000;
const DiffContextLines = 3;

const KindIcons: Record<AcpToolKind, string> = {
    read: "fa-file-lines",
    edit: "fa-pen-to-square",
    delete: "fa-trash",
    move: "fa-right-left",
    search: "fa-magnifying-glass",
    execute: "fa-terminal",
    think: "fa-brain",
    fetch: "fa-globe",
    switch_mode: "fa-shuffle",
    other: "fa-wrench",
};

const StatusIcons: Record<AcpToolStatus, string> = {
    pending: "fa-regular fa-clock text-gray-400",
    in_progress: "fa-solid fa-spinner fa-spin text-accent",
    completed: "fa-solid fa-check text-green-500",
    failed: "fa-solid fa-xmark text-red-500",
};

const DiffView = memo(({ path, oldText, newText }: { path: string; oldText?: string; newText: string }) => {
    const lines = useMemo(
        () => trimDiffContext(diffLines(oldText ?? "", newText ?? ""), DiffContextLines),
        [oldText, newText]
    );
    return (
        <div className="my-1 border border-zinc-700 rounded overflow-hidden">
            <div className="px-2 py-1 bg-zinc-800/80 flex items-center gap-2">
                <FilePathLink path={path} />
                {oldText == null && <span className="text-[11px] text-green-400">new file</span>}
            </div>
            <pre className="m-0 max-h-80 overflow-auto font-mono text-[12px] leading-[1.45]">
                {lines.map((line, idx) =>
                    line == null ? (
                        <div key={idx} className="px-2 text-muted select-none">
                            ⋯
                        </div>
                    ) : (
                        <div
                            key={idx}
                            className={cn(
                                "px-2 whitespace-pre",
                                line.op === "+" && "bg-green-500/15 text-green-300",
                                line.op === "-" && "bg-red-500/15 text-red-300",
                                line.op === " " && "text-secondary"
                            )}
                        >
                            {line.op} {line.text}
                        </div>
                    )
                )}
            </pre>
        </div>
    );
});
DiffView.displayName = "DiffView";

const TerminalView = memo(({ terminalId, live }: { terminalId: string; live: boolean }) => {
    const [output, setOutput] = useState<TerminalOutputResponse>(null);
    const [released, setReleased] = useState(false);

    useEffect(() => {
        let disposed = false;
        let timer: ReturnType<typeof setTimeout> = null;
        const poll = async () => {
            try {
                const rsp = await AgentModel.getInstance().terminalOutput(terminalId);
                if (disposed) {
                    return;
                }
                setOutput(rsp);
                if (rsp.exitStatus == null && live) {
                    timer = setTimeout(poll, TerminalPollMs);
                }
            } catch {
                // the agent released the terminal; keep showing the last output
                if (!disposed) {
                    setReleased(true);
                }
            }
        };
        poll();
        return () => {
            disposed = true;
            clearTimeout(timer);
        };
    }, [terminalId, live]);

    const exit = output?.exitStatus;
    return (
        <div className="my-1 rounded bg-black border border-zinc-700 overflow-hidden">
            <pre className="m-0 px-2 py-1 max-h-72 overflow-auto font-mono text-[12px] text-secondary whitespace-pre-wrap break-all">
                {output?.output || (released ? "(terminal output is no longer available)" : "")}
            </pre>
            {(exit != null || output?.truncated) && (
                <div className="px-2 py-0.5 text-[11px] text-muted border-t border-zinc-700">
                    {output?.truncated && <span className="mr-2">output truncated</span>}
                    {exit?.exitCode != null && <span>exit code {exit.exitCode}</span>}
                    {exit?.signal != null && <span>signal {exit.signal}</span>}
                </div>
            )}
        </div>
    );
});
TerminalView.displayName = "TerminalView";

function ToolContentView({ content, live }: { content: AcpToolCallContent; live: boolean }) {
    switch (content.type) {
        case "content":
            return <ContentBlockView block={content.content} />;
        case "diff":
            return <DiffView path={content.path} oldText={content.oldText} newText={content.newText} />;
        case "terminal":
            return <TerminalView terminalId={content.terminalId} live={live} />;
        case "session":
            return <div className="text-[12px] text-muted font-mono">subagent session {content.sessionId}</div>;
    }
    return null;
}

function RawJson({ label, value }: { label: string; value: any }) {
    const [open, setOpen] = useState(false);
    if (value == null) {
        return null;
    }
    const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
    return (
        <div className="mt-1">
            <button
                type="button"
                className="text-[11px] text-muted hover:text-secondary cursor-pointer bg-transparent border-0 p-0"
                onClick={() => setOpen(!open)}
            >
                <i className={cn("fa text-[9px] w-3", open ? "fa-chevron-down" : "fa-chevron-right")} />
                {label}
            </button>
            {open && (
                <pre className="m-0 mt-1 px-2 py-1 rounded bg-black max-h-60 overflow-auto font-mono text-[11px] text-secondary whitespace-pre-wrap break-all">
                    {text}
                </pre>
            )}
        </div>
    );
}

export const ToolCallView = memo(({ toolCall }: { toolCall: AcpToolCall }) => {
    const status = toolCall.status ?? "pending";
    const hasDiff = toolCall.content?.some((c) => c.type === "diff") ?? false;
    const [userOpen, setUserOpen] = useState<boolean>(null);
    const isOpen = userOpen ?? (hasDiff || status === "failed");
    const live = status === "pending" || status === "in_progress";
    const hasDetails =
        (toolCall.content?.length ?? 0) > 0 ||
        toolCall.rawInput != null ||
        toolCall.rawOutput != null ||
        (toolCall.locations?.length ?? 0) > 1;
    const firstLocation = toolCall.locations?.[0];

    return (
        <div className="text-[13px]">
            <div
                className={cn("flex items-start gap-2 py-0.5 min-w-0", hasDetails && "cursor-pointer")}
                onClick={() => hasDetails && setUserOpen(!isOpen)}
            >
                <i
                    className={cn(
                        "fa-solid w-4 mt-[3px] text-center text-[12px] text-secondary",
                        KindIcons[toolCall.kind ?? "other"] ?? KindIcons.other
                    )}
                />
                <div className="flex-1 min-w-0">
                    <span className="text-primary break-words">{toolCall.title || toolCall.name || "Tool call"}</span>
                    {firstLocation && !isOpen && (
                        <FilePathLink className="ml-2" path={firstLocation.path} line={firstLocation.line} />
                    )}
                </div>
                <i className={cn("w-4 mt-[3px] text-center text-[12px]", StatusIcons[status] ?? StatusIcons.pending)} />
                {hasDetails && (
                    <i
                        className={cn(
                            "fa w-3 mt-[4px] text-[10px] text-muted",
                            isOpen ? "fa-chevron-down" : "fa-chevron-right"
                        )}
                    />
                )}
            </div>
            {isOpen && (
                <div className="ml-6 mb-1">
                    {toolCall.locations?.map((loc, idx) => (
                        <div key={idx}>
                            <FilePathLink path={loc.path} line={loc.line} />
                        </div>
                    ))}
                    {toolCall.content?.map((content, idx) => (
                        <ToolContentView key={idx} content={content} live={live} />
                    ))}
                    <RawJson label="Input" value={toolCall.rawInput} />
                    <RawJson label="Output" value={toolCall.rawOutput} />
                </div>
            )}
        </div>
    );
});
ToolCallView.displayName = "ToolCallView";
