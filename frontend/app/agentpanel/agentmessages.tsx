// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 依赖 AgentModel 的 sessionAtom 与 isStreamingAtom；依赖 ./acp-reducer 的 groupTimeline 与 copyableReplyIds；依赖 ./agentcontent 与 ./agenttoolcall 渲染条目；依赖 blocksToText 取复制文本与 CopyButton
 * [OUTPUT]: 导出 AgentMessages
 * [POS]: 渲染 Agent 时间线和可折叠工具循环。流式期间自动贴底。左侧索引定位用户消息。每轮完成后可复制该轮最后一条助手消息。
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import { CopyButton } from "@/app/element/copybutton";
import { cn, fireAndForget } from "@/util/util";
import { useAtomValue } from "jotai";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { copyableReplyIds, groupTimeline, type TimelineGroup } from "./acp-reducer";
import type { TimelineItem } from "./acptypes";
import { AgentModel } from "./agent-model";
import { blocksToText, ContentBlocks } from "./agentcontent";
import { ToolCallView } from "./agenttoolcall";

const StickToBottomPx = 40;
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

type WorkGroupProps = { group: Extract<TimelineGroup, { kind: "work" }>; active: boolean };

// The tool loop: open while the agent is still working in it, folded once a later message arrives.
const WorkGroup = memo(({ group, active }: WorkGroupProps) => {
    const [userOpen, setUserOpen] = useState<boolean>(null);
    const hasFailure = group.items.some((item) => item.kind === "tool" && item.toolCall.status === "failed");
    const isOpen = userOpen ?? active;
    const lastItem = group.items[group.items.length - 1];
    return (
        <div className="my-1.5 rounded-md border border-zinc-700/80 bg-zinc-800/30">
            <div
                className="flex items-center gap-2 px-2 py-1 cursor-pointer text-[12px] text-secondary hover:text-primary"
                onClick={() => setUserOpen(!isOpen)}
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
                <div data-user-message={item.id} className="flex justify-start text-left my-2">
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

function MessageNavigator({ messages, activeId, jump }: {
    messages: UserMessage[];
    activeId: string;
    jump: (id: string) => void;
}) {
    const [open, setOpen] = useState(false);
    if (!messages.length) return null;
    const lastIndex = messages.length - 1;
    const activeIndex = Math.max(0, messages.findIndex(message => message.id === activeId));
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
                {open && <div className="pointer-events-auto max-h-full min-w-0 w-64 overflow-y-auto overscroll-contain rounded-md border border-zinc-700 bg-zinc-900 p-1 shadow-lg">
                    {messages.map((m, i) => {
                        const label = blocksToText(m.blocks).replace(/\s+/g, " ").trim() || `User message ${i + 1}`;
                        return <button type="button" key={m.id} title={label} onClick={() => { jump(m.id); setOpen(false); }}
                            className={cn("flex w-full min-w-0 rounded px-2 py-1 text-xs hover:bg-zinc-700 focus:bg-zinc-700",
                                m.id === activeId && "bg-zinc-800 text-accent")}>
                            <span className="w-full min-w-0 truncate text-left">{label}</span>
                        </button>;
                    })}
                </div>}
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
    const messages = useMemo(() => session.items.filter((item): item is UserMessage => item.kind === "user"), [session.items]);
    const [activeId, setActiveId] = useState<string>(null);
    const scrollRef = useRef<HTMLDivElement>(null);
    const stickRef = useRef(true);
    const [scrollPos, setScrollPos] = useState({ atTop: true, atBottom: true });

    const updateScrollPos = () => {
        const elem = scrollRef.current;
        if (elem == null) {
            return;
        }
        const atBottom = elem.scrollHeight - elem.scrollTop - elem.clientHeight < StickToBottomPx;
        const atTop = elem.scrollTop < StickToBottomPx;
        let low = 0;
        let high = messages.length;
        const top = elem.getBoundingClientRect().top + 2;
        while (low < high) {
            const mid = Math.floor((low + high) / 2);
            const node = elem.querySelector(`[data-user-message="${CSS.escape(messages[mid].id)}"]`);
            if (node && node.getBoundingClientRect().top <= top) low = mid + 1;
            else high = mid;
        }
        setActiveId(messages[atBottom && !atTop ? messages.length - 1 : Math.max(0, low - 1)]?.id);
        stickRef.current = atBottom;
        setScrollPos((prev) => (prev.atTop === atTop && prev.atBottom === atBottom ? prev : { atTop, atBottom }));
    };

    useEffect(() => {
        const elem = scrollRef.current;
        if (elem && stickRef.current) {
            elem.scrollTop = elem.scrollHeight;
        }
        updateScrollPos();
    }, [session.items, isStreaming]);

    const jumpToTop = () => {
        stickRef.current = false;
        scrollRef.current?.scrollTo({ top: 0 });
    };

    // Jumping to the bottom also resumes following new output.
    const jumpToBottom = () => {
        stickRef.current = true;
        scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight });
    };

    return (
        <div className="flex-1 min-h-0 relative flex flex-col">
            <div
                ref={scrollRef}
                className={cn("flex-1 min-h-0 overflow-y-auto px-3 py-2", messages.length > 0 && "pl-5")}
                onScroll={updateScrollPos}
                onContextMenu={onContextMenu}
            >
                {groups.map((group, idx) => {
                    const isLast = idx === groups.length - 1;
                    if (group.kind === "work") {
                        return <WorkGroup key={group.id} group={group} active={isStreaming && isLast} />;
                    }
                    return (
                        <ItemView
                            key={group.item.id}
                            item={group.item}
                            streaming={isStreaming && isLast}
                            copyable={copyableIds.has(group.item.id)}
                        />
                    );
                })}
                {isStreaming &&
                    groups[groups.length - 1]?.kind === "item" &&
                    (groups[groups.length - 1] as any).item.kind === "user" && (
                        <div className="my-2 text-[12px] text-muted">
                            <i className="fa-solid fa-spinner fa-spin mr-2" />
                            Waiting for the agent…
                        </div>
                    )}
            </div>
            <MessageNavigator messages={messages} activeId={activeId} jump={id => {
                const elem = scrollRef.current;
                const target = elem?.querySelector(`[data-user-message="${CSS.escape(id)}"]`);
                if (!target) return;
                stickRef.current = false;
                elem.scrollTop += target.getBoundingClientRect().top - elem.getBoundingClientRect().top;
            }} />
            <div className="absolute right-3 bottom-2 flex flex-col gap-1 z-10">
                {!scrollPos.atTop && (
                    <button type="button" className={JumpButtonClass} title="Jump to the start" onClick={jumpToTop}>
                        <i className="fa-solid fa-angles-up" />
                    </button>
                )}
                {!scrollPos.atBottom && (
                    <button type="button" className={JumpButtonClass} title="Jump to the latest" onClick={jumpToBottom}>
                        <i className="fa-solid fa-angles-down" />
                    </button>
                )}
            </div>
        </div>
    );
});
AgentMessages.displayName = "AgentMessages";
