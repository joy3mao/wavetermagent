// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 依赖 AgentModel 的 inputAtom、attachmentsAtom、queuedPromptsAtom、sessionAtom（commands、modes、configOptions、usage）与 sendPrompt/cancel/setMode/setConfigOption
 * [OUTPUT]: 导出 AgentInput
 * [POS]: agentpanel 的输入区。输入框按内容增高，达到上限后内部滚动。负责本机听写、16px 图片预览和附件移除、斜杠命令补全、发送与停止；loop 进行中停止按钮（仅图标）与发送按钮并存，发出的消息进 AgentModel 的等待队列，队列内容逐条单行列出且每行可删除。↑/↓ 在光标处于首/末位时翻阅历史输入（historyPrev/historyNext）。选项栏由 agentoptions 提供。Enter 发送，Shift+Enter 换行
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

import { cn, fireAndForget } from "@/util/util";
import { useAtom, useAtomValue } from "jotai";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { AcpContentBlock } from "./acptypes";
import { localFileUrl } from "./agent-fileopen";
import { AgentModel } from "./agent-model";
import { AgentOptions } from "./agentoptions";
import { AgentVoice, insertDictation } from "./agentvoice";


function attachmentLabel(block: AcpContentBlock): string {
    switch (block.type) {
        case "image":
            return block.uri?.split("/").pop() ?? "image";
        case "audio":
            return "audio";
        case "resource_link":
            return block.name;
        case "resource":
            return block.resource.uri.split("/").pop();
        case "text":
            return "text";
    }
}

// One line per queued prompt: its text, then the names of whatever is attached to it.
function promptPreview(blocks: AcpContentBlock[]): string {
    const text = blocks
        .filter((block) => block.type === "text")
        .map((block) => (block as { text: string }).text)
        .join(" ")
        .replace(/\s+/g, " ")
        .trim();
    const files = blocks.filter((block) => block.type !== "text").map((block) => attachmentLabel(block));
    if (files.length === 0) {
        return text;
    }
    return [text, `[${files.join(", ")}]`].filter((part) => part !== "").join(" ");
}

function previewSource(block: AcpContentBlock): string | undefined {
    if (block.type === "image") return `data:${block.mimeType};base64,${block.data}`;
    if (block.type === "resource_link" && block.uri.startsWith("file://") &&
        (block.mimeType?.startsWith("image/") || /\.(png|jpe?g|gif|webp|bmp|avif|svg|ico)$/i.test(block.name))) {
        return localFileUrl(block.uri.slice("file://".length));
    }
}

const DraftAttachment = memo(({ block, index }: { block: AcpContentBlock; index: number }) => {
    const src = useMemo(() => previewSource(block), [block]);
    const [failed, setFailed] = useState<AcpContentBlock>(null);
    const showImage = src && failed !== block;
    const name = attachmentLabel(block);
    return (
        <div title={name} className={cn("shrink-0 flex items-center rounded-md bg-zinc-700 text-primary",
            showImage ? "gap-1 p-0.5 pl-1" : "gap-1 px-1.5 py-0.5 max-w-[200px] text-[11px]")}>
            {showImage ? (
                <img src={src} alt={name} decoding="async" draggable={false} className="size-[16px] rounded-sm object-contain"
                    onError={() => setFailed(block)} />
            ) : (
                <>
                    <i className="fa-solid fa-paperclip text-[10px]" />
                    <span className="truncate">{name}</span>
                </>
            )}
            <button type="button" aria-label={`Remove ${name}`} title="Remove attachment"
                className="flex size-4 shrink-0 items-center justify-center rounded-full cursor-pointer hover:bg-red-600 hover:text-white"
                onClick={() => AgentModel.getInstance().removeAttachment(index)}>
                <i className="fa-solid fa-xmark text-[11px]" />
            </button>
        </div>
    );
});
DraftAttachment.displayName = "DraftAttachment";

export const AgentInput = memo(() => {
    const model = AgentModel.getInstance();
    const [input, setInput] = useAtom(model.inputAtom);
    const attachments = useAtomValue(model.attachmentsAtom);
    const queued = useAtomValue(model.queuedPromptsAtom);
    const isStreaming = useAtomValue(model.isStreamingAtom);
    const isBusy = useAtomValue(model.isBusyAtom);
    const connection = useAtomValue(model.connAtom);
    const isConnecting = connection.status === "connecting";
    const sessionId = useAtomValue(model.sessionIdAtom);
    const panelVisible = useAtomValue(model.panelVisibleAtom);
    const { commands, readOnly } = useAtomValue(model.sessionAtom);
    const [commandIdx, setCommandIdx] = useState(0);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const commandListRef = useRef<HTMLDivElement>(null);
    const textareaRef = model.inputRef;

    const matchingCommands = useMemo(() => {
        const match = /^\/(\S*)$/.exec(input);
        if (match == null) {
            return [];
        }
        const prefix = match[1].toLowerCase();
        return commands.filter((cmd) => cmd.name.toLowerCase().startsWith(prefix));
    }, [input, commands]);

    useEffect(() => {
        setCommandIdx(0);
    }, [matchingCommands]);

    useEffect(() => {
        commandListRef.current?.querySelector('[data-active-command="true"]')?.scrollIntoView({ block: "nearest" });
    }, [commandIdx, matchingCommands]);

    const applyCommand = (name: string) => {
        setInput("/" + name + " ");
        textareaRef.current?.focus();
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
        if (e.nativeEvent.isComposing) {
            return;
        }
        if (matchingCommands.length > 0) {
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                e.preventDefault();
                const delta = e.key === "ArrowDown" ? 1 : -1;
                setCommandIdx((commandIdx + delta + matchingCommands.length) % matchingCommands.length);
                return;
            }
            if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey)) {
                e.preventDefault();
                applyCommand((matchingCommands[commandIdx] ?? matchingCommands[0]).name);
                return;
            }
        }
        if (matchingCommands.length === 0) {
            // A single-line draft answers to the arrows anywhere; a multiline one only at the very
            // start/end, where the caret has nowhere left to go. While browsing, they always walk the history.
            const browsing = model.isBrowsingHistory();
            const singleLine = !e.currentTarget.value.includes("\n");
            const atStart = e.currentTarget.selectionStart === 0 && e.currentTarget.selectionEnd === 0;
            const atEnd =
                e.currentTarget.selectionStart === e.currentTarget.value.length &&
                e.currentTarget.selectionEnd === e.currentTarget.value.length;
            if (e.key === "ArrowUp" && (browsing || singleLine || atStart) && model.historyPrev()) {
                e.preventDefault();
                return;
            }
            if (e.key === "ArrowDown" && (browsing || singleLine || atEnd) && model.historyNext()) {
                e.preventDefault();
                return;
            }
        }
        if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            model.sendPrompt();
            return;
        }
        if (e.key === "Escape" && isStreaming) {
            e.preventDefault();
            model.cancel();
        }
    };

    const handleFiles = (files: FileList) => {
        fireAndForget(async () => {
            for (const file of Array.from(files ?? [])) {
                await model.addFile(file);
            }
        });
    };

    const handlePaste = (e: React.ClipboardEvent) => {
        if (e.clipboardData.files.length === 0) {
            return;
        }
        e.preventDefault();
        handleFiles(e.clipboardData.files);
    };

    // sending stays possible while the agent works: what is typed then waits in the queue
    const canSend = !readOnly && !isConnecting && (input.trim() !== "" || attachments.length > 0);

    return (
        <div className="border-t border-gray-600 shrink-0 relative">
            {matchingCommands.length > 0 && (
                <div
                    ref={commandListRef}
                    className="absolute bottom-full left-2 right-2 mb-1 max-h-56 overflow-y-auto rounded-md border border-zinc-600 bg-zinc-900 shadow-lg z-20"
                >
                    {matchingCommands.map((cmd, idx) => (
                        <div
                            key={cmd.name}
                            data-active-command={idx === commandIdx}
                            className={cn(
                                "px-2 py-1 cursor-pointer text-[12px]",
                                idx === commandIdx ? "bg-accent/20" : "hover:bg-zinc-800"
                            )}
                            onMouseDown={(e) => {
                                e.preventDefault();
                                applyCommand(cmd.name);
                            }}
                        >
                            <span className="font-mono text-accent">/{cmd.name}</span>
                            {cmd.input?.hint && <span className="ml-1.5 font-mono text-muted">{cmd.input.hint}</span>}
                            {cmd.description && <div className="text-muted truncate">{cmd.description}</div>}
                        </div>
                    ))}
                </div>
            )}
            {attachments.length > 0 && (
                <div className="flex items-center gap-1.5 overflow-x-auto px-2 pt-1.5">
                    {attachments.map((block, idx) => (
                        <DraftAttachment key={idx} block={block} index={idx} />
                    ))}
                </div>
            )}
            {isConnecting && (
                <div className="px-3 pt-1.5 text-[12px] text-muted">
                    <i className="fa-solid fa-spinner fa-spin mr-1.5" />
                    Starting the agent… The first start can take several minutes while it downloads.
                </div>
            )}
            {queued.length > 0 && (
                <div className="px-3 pt-1.5 text-[12px] text-muted">
                    <div className="flex items-center gap-1.5">
                        <i className="fa-solid fa-clock shrink-0" />
                        <span>
                            {queued.length} message{queued.length > 1 ? "s" : ""} queued — sent in order as the agent
                            finishes:
                        </span>
                    </div>
                    <div className="mt-0.5 max-h-24 overflow-y-auto">
                        {queued.map((blocks, idx) => {
                            const preview = promptPreview(blocks);
                            return (
                                <div key={idx} className="flex items-center gap-1">
                                    <div className="flex-1 min-w-0 truncate" title={preview}>
                                        <span className="text-muted/60 mr-1">{idx + 1}.</span>
                                        {preview !== "" ? preview : "(empty)"}
                                    </div>
                                    <button
                                        type="button"
                                        title="Remove from the queue"
                                        className="shrink-0 cursor-pointer bg-transparent border-0 p-0 text-muted hover:text-red-400"
                                        onClick={() => model.removeQueuedPrompt(idx)}
                                    >
                                        <i className="fa-solid fa-xmark text-[11px]" />
                                    </button>
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}
            {readOnly && (
                <div className="flex items-center gap-2 border-b border-amber-700/50 px-3 py-1.5 text-[12px] text-amber-200">
                    <span className="flex-1">Read-only history. Another Codex process has this session open.</span>
                    <button
                        type="button"
                        className="shrink-0 cursor-pointer border-0 bg-transparent p-0 text-amber-100 underline disabled:opacity-50"
                        disabled={isBusy}
                        onClick={() => model.retryOpenSession()}
                    >
                        Retry
                    </button>
                </div>
            )}
            {/* 全局 .block 会把输入框撑到父容器全高，挤出下方的选项栏。 */}
            <textarea
                style={{ display: "block" }}
                ref={textareaRef}
                value={input}
                readOnly={readOnly}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={handleKeyDown}
                onPaste={handlePaste}
                placeholder={
                    readOnly
                        ? "Release the session in the other Codex client, then retry."
                        : isStreaming
                          ? "The agent is working… (Esc to stop)"
                          : "Message the agent, / for commands"
                }
                className="w-full field-sizing-content min-h-[calc(2lh+1rem)] max-h-[200px] text-white px-3 py-2 focus:outline-none resize-none overflow-auto bg-zinc-800/50 text-[13px]"
                rows={2}
            />
            <div className="flex items-center gap-2 px-2 py-1 bg-zinc-800/50">
                <AgentOptions />
                <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                        handleFiles(e.target.files);
                        e.target.value = "";
                    }}
                />
                <button
                    type="button"
                    title="Attach files"
                    disabled={readOnly}
                    className="shrink-0 w-6 h-6 flex items-center justify-center text-gray-400 hover:text-accent cursor-pointer bg-transparent border-0"
                    onClick={() => fileInputRef.current?.click()}
                >
                    <i className="fa fa-paperclip text-sm" />
                </button>
                <AgentVoice
                    disabled={readOnly || !panelVisible}
                    scope={JSON.stringify([connection.connId, sessionId])}
                    onTranscript={(text) => {
                        const textarea = textareaRef.current;
                        if (textarea == null) {
                            return;
                        }
                        const inserted = insertDictation(
                            textarea.value,
                            textarea.selectionStart,
                            textarea.selectionEnd,
                            text
                        );
                        setInput(inserted.text);
                        requestAnimationFrame(() => {
                            if (textarea.value === inserted.text) {
                                textarea.focus();
                                textarea.setSelectionRange(inserted.cursor, inserted.cursor);
                            }
                        });
                    }}
                />
                {isStreaming && (
                    <button
                        type="button"
                        title="Stop the agent (Esc)"
                        className="shrink-0 w-6 h-6 flex items-center justify-center rounded bg-red-600/80 hover:bg-red-600 text-white cursor-pointer border-0 transition-colors"
                        onClick={() => model.cancel()}
                    >
                        <i className="fa fa-stop text-[10px]" />
                    </button>
                )}
                <button
                    type="button"
                    title={isStreaming ? "Send when the agent finishes (Enter)" : "Send (Enter)"}
                    disabled={!canSend}
                    className={cn(
                        "shrink-0 w-6 h-6 flex items-center justify-center bg-transparent border-0",
                        canSend ? "text-accent/80 hover:text-accent cursor-pointer" : "text-gray-500"
                    )}
                    onClick={() => model.sendPrompt()}
                >
                    <i className={cn("fa text-sm", isBusy && !isStreaming ? "fa-spinner fa-spin" : "fa-paper-plane")} />
                </button>
            </div>
        </div>
    );
});
AgentInput.displayName = "AgentInput";
