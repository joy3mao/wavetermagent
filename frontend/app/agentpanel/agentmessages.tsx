// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 依赖 AgentModel 的 sessionAtom 与 isStreamingAtom；依赖 ./acp-reducer 的 groupTimeline 与 copyableReplyIds；依赖 ./agentcontent 与 ./agenttoolcall 渲染条目；依赖 blocksToText 取复制文本与 CopyButton
 * [OUTPUT]: 导出 AgentMessages
 * [POS]: 渲染 Agent 时间线和可折叠工具循环。历史首屏定位末页，贴底时跟随内容高度变化。虚拟列表只为屏外消息占位。可见行由浏览器按实际高度排列。用户气泡靠右，左侧索引定位用户消息。每轮完成后可复制该轮最后一条助手消息。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

import { CopyButton } from "@/app/element/copybutton";
import { cn, fireAndForget } from "@/util/util";
import { useAtomValue } from "jotai";
import { useVirtualizer } from "@tanstack/react-virtual";
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { copyableReplyIds, groupTimeline, type TimelineGroup } from "./acp-reducer";
import type { TimelineItem } from "./acptypes";
import { AgentModel } from "./agent-model";
import { blocksToText, ContentBlocks } from "./agentcontent";
import { ToolCallView } from "./agenttoolcall";

const StickToBottomPx = 40;
const HistoryPageSize = 40;
const JumpButtonClass =
    "w-7 h-7 flex items-center justify-center rounded-full bg-zinc-700/90 hover:bg-zinc-600 text-secondary hover:text-white text-[12px] cursor-pointer border border-zinc-600 shadow transition-colors";

const NoticeStyles = {
    info: "border-zinc-600 text-secondary",
    warning: "border-yellow-600/60 text-yellow-300",
    error: "border-red-600/60 text-red-300",
};

const ThoughtView = memo(
    ({ item, streaming }: { item: Extract<TimelineItem, { kind: "thought" }>; streaming: boolean }) => {
        const [userOpen, setUserOpen] = useState<boolean>(null);
        const isOpen = userOpen ?? streaming;
        return (
            <div className="text-[13px]">
                <div
                    className="flex items-center gap-2 py-0.5 cursor-pointer text-secondary"
                    onClick={() => setUserOpen(!isOpen)}
                >
                    <i className={cn("fa-solid fa-brain w-4 text-center text-[12px]", streaming && "text-accent")} />
                    <span className="flex-1 italic">{streaming ? "Thinking…" : "Thought"}</span>
                    <i
                        className={cn("fa w-3 text-[10px] text-muted", isOpen ? "fa-chevron-down" : "fa-chevron-right")}
                    />
                </div>
                {isOpen && (
                    <div className="ml-6 pl-3 mb-1 border-l-2 border-zinc-700 opacity-80 text-[13px]">
                        <ContentBlocks blocks={item.blocks} streaming={streaming} />
                    </div>
                )}
            </div>
        );
    }
);
ThoughtView.displayName = "ThoughtView";

function workSummary(group: Extract<TimelineGroup, { kind: "work" }>): string {
    const parts: string[] = [];
    if (group.toolCount > 0) {
        parts.push(`${group.toolCount} tool call${group.toolCount > 1 ? "s" : ""}`);
    }
    if (group.thoughtCount > 0) {
        parts.push(`${group.thoughtCount} thought${group.thoughtCount > 1 ? "s" : ""}`);
    }
    return parts.join(", ");
}

type WorkGroupProps = { group: Extract<TimelineGroup, { kind: "work" }>; active: boolean; expanded: Map<string, boolean> };

// The tool loop: open while the agent is still working in it, folded once a later message arrives.
const WorkGroup = memo(({ group, active, expanded }: WorkGroupProps) => {
    const [userOpen, setUserOpen] = useState(() => expanded.get(group.id));
    const hasFailure = group.items.some((item) => item.kind === "tool" && item.toolCall.status === "failed");
    const isOpen = userOpen ?? active;
    const lastItem = group.items[group.items.length - 1];
    return (
        <div className="my-1.5 rounded-md border border-zinc-700/80 bg-zinc-800/30">
            <div
                className="flex items-center gap-2 px-2 py-1 cursor-pointer text-[12px] text-secondary hover:text-primary"
                onClick={() => { expanded.set(group.id, !isOpen); setUserOpen(!isOpen); }}
            >
                <i className={cn("fa w-3 text-[10px]", isOpen ? "fa-chevron-down" : "fa-chevron-right")} />
                <i className={cn("fa-solid", active ? "fa-spinner fa-spin text-accent" : "fa-list-check")} />
                <span className="flex-1 truncate">
                    {active ? "Working" : "Worked"} · {workSummary(group)}
                </span>
                {hasFailure && (
                    <i className="fa-solid fa-triangle-exclamation text-red-400" title="A tool call failed" />
                )}
            </div>
            {isOpen && (
                <div className="px-2 pb-1.5 border-t border-zinc-700/80">
                    {group.items.map((item) =>
                        item.kind === "tool" ? (
                            <ToolCallView key={item.id} toolCall={item.toolCall} />
                        ) : item.kind === "thought" ? (
                            <ThoughtView key={item.id} item={item} streaming={active && item === lastItem} />
                        ) : null
                    )}
                </div>
            )}
        </div>
    );
});
WorkGroup.displayName = "WorkGroup";

const ItemView = memo(
    ({
        item,
        streaming,
        copyable,
    }: {
        item: TimelineItem;
        streaming: boolean;
        copyable?: boolean;
    }) => {
        const copyText = useMemo(
            () => (item.kind === "assistant" ? blocksToText(item.blocks) : ""),
            [item.kind === "assistant" ? item.blocks : null]
        );
        if (item.kind === "user") {
            return (
                <div data-user-message={item.id} className="flex justify-end text-left my-2">
                    <div className="max-w-[90%] rounded-lg bg-accent/15 border border-accent/30 px-3 py-2 text-[13px] text-primary">
                        <ContentBlocks blocks={item.blocks} plainText />
                    </div>
                </div>
            );
        }
        if (item.kind === "assistant") {
            const showCopy = copyable && !streaming && copyText !== "";
            return (
                <div className="group my-2 text-[13px] min-w-0">
                    <ContentBlocks blocks={item.blocks} streaming={streaming} />
                    {showCopy && (
                        <div className="flex items-center gap-1 mt-1 opacity-0 group-hover:opacity-100 transition-opacity">
                            <CopyButton
                                title="Copy this reply"
                                className="!text-[11px] !text-muted hover:!text-accent"
                                onClick={() => fireAndForget(() => navigator.clipboard.writeText(copyText))}
                            />
                        </div>
                    )}
                </div>
            );
        }
        if (item.kind === "notice") {
            return (
                <div
                    className={cn(
                        "my-2 px-2 py-1 rounded border text-[12px]",
                        NoticeStyles[item.severity] ?? NoticeStyles.info
                    )}
                >
                    <div>{item.title}</div>
                    {item.description && (
                        <pre className="m-0 mt-1 whitespace-pre-wrap break-words font-mono text-[11px] opacity-80">
                            {item.description}
                        </pre>
                    )}
                </div>
            );
        }
        return null;
    }
);
ItemView.displayName = "ItemView";

const MessageDotCount = 5;

type UserMessage = Extract<TimelineItem, { kind: "user" }>;

function NavigatorList({ messages, activeId, select }: {
    messages: UserMessage[];
    activeId: string;
    select: (id: string) => void;
}) {
    const ref = useRef<HTMLDivElement>(null);
    const rowHeight = 24;
    const list = useVirtualizer({
        count: messages.length, getScrollElement: () => ref.current,
        estimateSize: () => rowHeight, overscan: 4,
    });
    return <div ref={ref} className="pointer-events-auto max-h-full min-w-0 w-64 overflow-y-auto overscroll-contain rounded-md border border-zinc-700 bg-zinc-900 p-1 shadow-lg">
        <div className="relative" style={{ height: list.getTotalSize() }}>
            {list.getVirtualItems().map(row => {
                const message = messages[row.index];
                const label = blocksToText(message.blocks).replace(/\s+/g, " ").trim() || `User message ${row.index + 1}`;
                return <button type="button" key={message.id} title={label} onClick={() => select(message.id)}
                    style={{ top: row.start, height: rowHeight }}
                    className={cn("absolute left-0 flex items-center w-full min-w-0 rounded px-2 text-xs hover:bg-zinc-700 focus:bg-zinc-700",
                        message.id === activeId && "bg-zinc-800 text-accent")}>
                    <span className="w-full min-w-0 truncate text-left">{label}</span>
                </button>;
            })}
        </div>
    </div>;
}

function MessageNavigator({ messages, activeIndex, jump }: {
    messages: UserMessage[];
    activeIndex: number;
    jump: (id: string) => void;
}) {
    const [open, setOpen] = useState(false);
    if (!messages.length) return null;
    const lastIndex = messages.length - 1;
    const activeId = messages[activeIndex]?.id;
    const activeDot = lastIndex < MessageDotCount ? activeIndex : Math.round(activeIndex * (MessageDotCount - 1) / lastIndex);

    return (
        <div className="absolute inset-y-2 left-0 z-10 flex max-w-full items-center pointer-events-none">
            <nav aria-label="User messages" className="relative flex items-center h-full min-w-0 pointer-events-none"
                onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}
                onFocus={() => setOpen(true)} onBlur={e => {
                    if (!e.currentTarget.contains(e.relatedTarget)) setOpen(false);
                }}
                onKeyDown={e => {
                    if (e.key === "Escape" && open) {
                        e.stopPropagation();
                        e.currentTarget.querySelector<HTMLButtonElement>('[aria-current="location"]')?.focus();
                        setOpen(false);
                    }
                }}>
                <div className="pointer-events-auto max-h-full overflow-y-auto overscroll-contain rounded-r bg-zinc-800/90 py-1 [scrollbar-width:none]">
                    {Array.from({ length: MessageDotCount }, (_, dot) => {
                        const index = lastIndex < MessageDotCount ? dot : Math.round(dot * lastIndex / (MessageDotCount - 1));
                        const message = messages[index];
                        if (!message) {
                            return <span key={dot} aria-hidden="true" className="flex w-4 h-3 items-center justify-center">
                                <span className="size-1.5 rounded-full bg-zinc-700" />
                            </span>;
                        }
                        return <button type="button" key={dot} aria-label={`Go to user message ${index + 1}`}
                            aria-current={dot === activeDot ? "location" : undefined}
                            className="flex w-4 h-3 items-center justify-center cursor-pointer"
                            onClick={() => jump(message.id)}>
                            <span className={cn("size-1.5 rounded-full", dot === activeDot ? "bg-accent" : "bg-zinc-500")} />
                        </button>;
                    })}
                </div>
                {open && <NavigatorList messages={messages} activeId={activeId} select={id => { jump(id); setOpen(false); }} />}
            </nav>
        </div>
    );
}

export const AgentMessages = memo(({ onContextMenu }: { onContextMenu?: (e: React.MouseEvent) => void }) => {
    const model = AgentModel.getInstance();
    const session = useAtomValue(model.sessionAtom);
    const isStreaming = useAtomValue(model.isStreamingAtom);
    const groups = useMemo(() => groupTimeline(session.items), [session.items]);
    const copyableIds = useMemo(() => copyableReplyIds(session.items, isStreaming), [session.items, isStreaming]);
    const { messages, positions, usersByGroup } = useMemo(() => {
        const messages: UserMessage[] = [];
        const positions = new Map<string, number>();
        const usersByGroup = groups.map((group, index) => {
            if (group.kind === "item" && group.item.kind === "user") {
                messages.push(group.item);
                positions.set(group.item.id, index);
            }
            return messages.length - 1;
        });
        return { messages, positions, usersByGroup };
    }, [groups]);
    const expanded = useRef(new Map<string, boolean>());
    const scrollRef = useRef<HTMLDivElement>(null);
    const contentRef = useRef<HTMLDivElement>(null);
    const pinned = useRef(true);
    const [firstGroup, setFirstGroup] = useState(() => Math.max(0, groups.length - HistoryPageSize));
    const pendingJump = useRef<number | null>(null);
    const start = Math.min(firstGroup, Math.max(0, groups.length - 1));
    const count = groups.length - start;
    const groupKey = useCallback((index: number) => start + index, [start]);
    const list = useVirtualizer({
        count,
        getItemKey: groupKey,
        getScrollElement: () => scrollRef.current,
        estimateSize: () => 96,
        initialOffset: () => count * 96,
        paddingStart: 8,
        paddingEnd: 8,
        overscan: 6,
        // 翻页时保留阅读位置。贴底时只由面板跟随实际内容高度。
        anchorTo: pinned.current ? "start" : "end",
    });
    // 卡片折叠与流式文本换行会同时改变行高。只估算屏外空间，避免相邻行重叠。
    const rows = list.getVirtualItems();
    const paddingTop = rows[0]?.start ?? 0;
    const paddingBottom = Math.max(0, list.getTotalSize() - (rows.at(-1)?.end ?? 0));
    const alignBottom = useCallback(() => {
        const el = scrollRef.current;
        if (el && pinned.current && el.scrollHeight - el.clientHeight - el.scrollTop > 1) {
            el.scrollTop = el.scrollHeight;
        }
    }, []);
    useLayoutEffect(alignBottom, [alignBottom, groups, isStreaming, rows]);
    useLayoutEffect(() => {
        const observer = new ResizeObserver(alignBottom);
        observer.observe(contentRef.current, { box: "border-box" });
        observer.observe(scrollRef.current);
        return () => observer.disconnect();
    }, [alignBottom]);
    const loadEarlier = () => {
        if (start > 0 && scrollRef.current?.scrollTop < 120 && pendingJump.current == null) {
            pinned.current = false;
            setFirstGroup(Math.max(0, start - HistoryPageSize));
        }
    };
    const jumpToGroup = (index: number) => {
        pinned.current = false;
        if (index >= start) {
            list.scrollToIndex(index - start, { align: "start" });
        } else {
            pendingJump.current = index;
            setFirstGroup(Math.max(0, index - 1));
        }
    };
    useLayoutEffect(() => {
        const index = pendingJump.current;
        if (index != null && index >= start) {
            pendingJump.current = null;
            list.scrollToIndex(index - start, { align: "start" });
        }
    }, [start, list]);
    const jumpToLatest = () => {
        pinned.current = true;
        alignBottom();
    };
    const atTop = start === 0 && (list.scrollOffset ?? 0) < StickToBottomPx;
    const [atBottom, setAtBottom] = useState(true);
    const currentUser = atBottom && !atTop ? messages.length - 1 : usersByGroup[start + (list.range?.startIndex ?? 0)];
    const activeIndex = Math.max(0, currentUser ?? 0);

    return (
        <div className="flex-1 min-h-0 relative flex flex-col">
            <div
                ref={scrollRef}
                className={cn("flex-1 min-h-0 overflow-y-auto px-3", messages.length > 0 && "pl-5")}
                style={{ overflowAnchor: "none" }}
                onScroll={e => {
                    const el = e.currentTarget;
                    const atEnd = el.scrollHeight - el.scrollTop - el.clientHeight <= 1;
                    setAtBottom(atEnd);
                    if (!pinned.current && !atEnd) loadEarlier();
                    if (atEnd) pinned.current = true;
                }}
                onWheel={e => { pinned.current = false; if (e.deltaY < 0) loadEarlier(); }}
                onTouchStart={() => { pinned.current = false; }}
                onPointerDown={() => { pinned.current = false; }}
                onKeyDown={() => { pinned.current = false; }}
                onContextMenu={onContextMenu}
            >
                <div ref={contentRef} style={{ paddingTop, paddingBottom }}>
                    {rows.map(row => {
                        const group = groups[start + row.index];
                        const isLive = isStreaming && row.index === count - 1;
                        return <div key={group.kind === "work" ? group.id : group.item.id}
                            data-index={row.index} ref={list.measureElement}
                            className="w-full flow-root">
                            {group.kind === "work"
                                ? <WorkGroup group={group} active={isLive} expanded={expanded.current} />
                                : <ItemView item={group.item} streaming={isLive} copyable={copyableIds.has(group.item.id)} />}
                            {isLive && group.kind === "item" && group.item.kind === "user" && (
                                <div className="my-2 text-[12px] text-muted">
                                    <i className="fa-solid fa-spinner fa-spin mr-2" />
                                    Waiting for the agent…
                                </div>
                            )}
                        </div>;
                    })}
                </div>
            </div>
            <MessageNavigator messages={messages} activeIndex={activeIndex} jump={id => {
                const index = positions.get(id);
                if (index != null) jumpToGroup(index);
            }} />
            <div className="absolute right-3 bottom-2 flex flex-col gap-1 z-10">
                {!atTop && (
                    <button type="button" className={JumpButtonClass} title="Jump to the start" onClick={() => jumpToGroup(0)}>
                        <i className="fa-solid fa-angles-up" />
                    </button>
                )}
                {!atBottom && (
                    <button type="button" className={JumpButtonClass} title="Jump to the latest" onClick={jumpToLatest}>
                        <i className="fa-solid fa-angles-down" />
                    </button>
                )}
            </div>
        </div>
    );
});
AgentMessages.displayName = "AgentMessages";
