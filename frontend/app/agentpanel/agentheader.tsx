// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 依赖 AgentModel 的 agentsAtom、activeAgentAtom、connAtom、sessionAtom、sessionListAtom、cwdAtom 与会话方法（含 clearTimeline）；依赖 createBlock 打开 agents.json 配置
 * [OUTPUT]: 导出 AgentHeader
 * [POS]: agentpanel 的头部。负责选择 agent、新建会话、浏览并重开历史会话、设置工作目录、清屏、启动与停止进程（同一个电源按钮）
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import { createBlock } from "@/app/store/global";
import { cn, fireAndForget } from "@/util/util";
import {
    autoUpdate,
    flip,
    FloatingFocusManager,
    FloatingPortal,
    offset,
    shift,
    useClick,
    useDismiss,
    useFloating,
    useInteractions,
    useListNavigation,
    useRole,
} from "@floating-ui/react";
import { useAtomValue } from "jotai";
import { memo, useEffect, useRef, useState } from "react";
import { AgentModel } from "./agent-model";
import { AgentIcon } from "./agenticon";
import { AgentInfo } from "./agentinfo";
import { WorkspaceBar, WorkspacePicker } from "./agentworkspace";

const IconButtonClass =
    "w-6 h-6 flex items-center justify-center rounded text-gray-400 hover:text-white cursor-pointer transition-colors bg-transparent border-0 shrink-0";

function openAgentSettings() {
    fireAndForget(async () => {
        await createBlock({ meta: { view: "waveconfig", file: "agents.json" } }, false, true);
    });
}

const SessionHistory = memo(({ onClose }: { onClose: () => void }) => {
    const model = AgentModel.getInstance();
    const sessions = useAtomValue(model.sessionListAtom);
    const currentId = useAtomValue(model.sessionIdAtom);
    const nextCursor = useAtomValue(model.sessionListCursorAtom);
    const conn = useAtomValue(model.connAtom);
    const canDelete = conn.capabilities?.sessionCapabilities?.delete != null;
    // Deleting removes the stored session for good, so the trash icon only arms a confirmation.
    const [pendingDeleteId, setPendingDeleteId] = useState<string>(null);
    useEffect(() => {
        setPendingDeleteId(null);
        if (conn.status === "connected") {
            void model.refreshSessionList();
        }
    }, [conn.connId, conn.status, model]);
    if (sessions == null) {
        return <div className="px-3 py-2 text-[12px] text-muted border-b border-gray-600">Loading sessions…</div>;
    }
    if (sessions.length === 0) {
        return <div className="px-3 py-2 text-[12px] text-muted border-b border-gray-600">No earlier sessions.</div>;
    }
    return (
        <div className="max-h-60 overflow-y-auto border-b border-gray-600 bg-zinc-900/60">
            {sessions.map((info) => (
                <div
                    key={info.sessionId}
                    className={cn(
                        "flex items-center gap-2 px-3 py-1 text-[12px] cursor-pointer hover:bg-zinc-800",
                        info.sessionId === currentId && "bg-accent/10"
                    )}
                    onClick={() => {
                        onClose();
                        model.openSession(info);
                    }}
                >
                    <div className="flex-1 min-w-0">
                        <div className="truncate text-primary">{info.title || info.sessionId}</div>
                        <div className="flex gap-2 text-[11px] text-muted">
                            {info.updatedAt && (
                                <span className="shrink-0">{new Date(info.updatedAt).toLocaleString()}</span>
                            )}
                            {info.cwd && (
                                <span className="truncate font-mono" title={info.cwd}>
                                    {info.cwd.split("/").slice(-2).join("/")}
                                </span>
                            )}
                        </div>
                    </div>
                    {canDelete && pendingDeleteId !== info.sessionId && (
                        <i
                            className="fa-solid fa-trash text-[11px] text-muted hover:text-red-400"
                            title="Delete session"
                            onClick={(e) => {
                                e.stopPropagation();
                                setPendingDeleteId(info.sessionId);
                            }}
                        />
                    )}
                    {canDelete && pendingDeleteId === info.sessionId && (
                        <div className="flex items-center gap-1.5 shrink-0" onClick={(e) => e.stopPropagation()}>
                            <span
                                className="px-1.5 py-0.5 rounded bg-red-600/80 hover:bg-red-600 text-white text-[11px]"
                                title="This cannot be undone"
                                onClick={() => {
                                    setPendingDeleteId(null);
                                    model.deleteSession(info);
                                }}
                            >
                                Delete
                            </span>
                            <span
                                className="px-1.5 py-0.5 rounded bg-zinc-700 hover:bg-zinc-600 text-primary text-[11px]"
                                onClick={() => setPendingDeleteId(null)}
                            >
                                Cancel
                            </span>
                        </div>
                    )}
                </div>
            ))}
            {nextCursor != null && (
                <div
                    className="px-3 py-1.5 text-[12px] text-accent cursor-pointer hover:bg-zinc-800"
                    onClick={() => model.loadMoreSessions()}
                >
                    Load more…
                </div>
            )}
        </div>
    );
});
SessionHistory.displayName = "SessionHistory";

function AgentSelector({ title }: { title: string }) {
    const model = AgentModel.getInstance();
    const agents = useAtomValue(model.agentsAtom);
    const current = useAtomValue(model.activeAgentAtom);
    const [open, setOpen] = useState(false);
    const [activeIndex, setActiveIndex] = useState<number>(null);
    const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
    const selectedIndex = agents.findIndex((agent) => agent.id === current?.id);

    const { refs, floatingStyles, context } = useFloating({
        open,
        onOpenChange: setOpen,
        placement: "bottom-start",
        middleware: [offset(4), flip(), shift({ padding: 6 })],
        whileElementsMounted: autoUpdate,
    });
    const click = useClick(context);
    const dismiss = useDismiss(context);
    const role = useRole(context, { role: "menu" });
    const navigation = useListNavigation(context, {
        listRef: itemRefs,
        activeIndex,
        selectedIndex: selectedIndex >= 0 ? selectedIndex : null,
        onNavigate: setActiveIndex,
        loop: true,
    });
    const { getReferenceProps, getFloatingProps, getItemProps } = useInteractions([click, dismiss, role, navigation]);

    return (
        <>
            <button
                type="button"
                ref={refs.setReference}
                {...getReferenceProps()}
                className="flex min-w-0 max-w-[178px] items-center gap-1.5 rounded border-0 bg-transparent px-1 text-sm font-semibold text-white cursor-pointer hover:bg-zinc-800 focus-visible:outline-1 focus-visible:outline-accent"
                aria-label={`Switch agent, ${current?.["display:name"] || current?.id || "no agent enabled"}`}
                disabled={agents.length === 0}
                title={title}
            >
                <AgentIcon agent={current} sizePx={15} />
                <span className="truncate">{current?.["display:name"] || current?.id || "No agent enabled"}</span>
                <i className="fa-solid fa-angle-down shrink-0 text-[10px] text-muted" aria-hidden="true" />
            </button>
            {open && (
                <FloatingPortal>
                    <FloatingFocusManager context={context} modal={false} initialFocus={-1}>
                        <div
                            ref={refs.setFloating}
                            style={floatingStyles}
                            {...getFloatingProps()}
                            aria-label="Agents"
                            className="z-[1000] min-w-[150px] max-w-[min(280px,90vw)] max-h-[min(280px,70vh)] overflow-y-auto rounded-md border border-zinc-700 bg-zinc-900 p-1 shadow-lg"
                        >
                            {agents.map((agent, index) => {
                                const selected = agent.id === current?.id;
                                return (
                                    <button
                                        key={agent.id}
                                        type="button"
                                        ref={(node) => {
                                            itemRefs.current[index] = node;
                                        }}
                                        {...getItemProps({
                                            onClick: () => {
                                                setOpen(false);
                                                if (!selected) {
                                                    fireAndForget(() => model.selectAgent(agent.id));
                                                }
                                            },
                                        })}
                                        role="menuitemradio"
                                        aria-checked={selected}
                                        disabled={!agent.available}
                                        tabIndex={activeIndex === index ? 0 : -1}
                                        className={cn(
                                            "flex w-full items-center gap-2 rounded border-0 px-2 py-1 text-left text-[13px] outline-none",
                                            agent.available
                                                ? "cursor-pointer text-primary hover:bg-zinc-700 focus:bg-zinc-700"
                                                : "text-muted",
                                            selected ? "bg-accent/15" : "bg-transparent"
                                        )}
                                    >
                                        <span className="flex w-4 shrink-0 items-center justify-center">
                                            <AgentIcon agent={agent} sizePx={14} />
                                        </span>
                                        <span className="flex-1 truncate">
                                            {agent["display:name"] || agent.id}
                                            {!agent.available &&
                                                (agent.installed === false ? " (not installed)" : " (disabled)")}
                                        </span>
                                        <i
                                            className={cn(
                                                "fa-solid fa-check shrink-0 text-[10px] text-accent",
                                                !selected && "invisible"
                                            )}
                                            aria-hidden="true"
                                        />
                                    </button>
                                );
                            })}
                        </div>
                    </FloatingFocusManager>
                </FloatingPortal>
            )}
        </>
    );
}

export const AgentHeader = memo(() => {
    const model = AgentModel.getInstance();
    const activeAgent = useAtomValue(model.activeAgentAtom);
    const conn = useAtomValue(model.connAtom);
    const session = useAtomValue(model.sessionAtom);
    const [showHistory, setShowHistory] = useState(false);
    const [showWorkspaces, setShowWorkspaces] = useState(false);
    const [showInfo, setShowInfo] = useState(false);
    const isConnected = conn.status === "connected";
    const isConnecting = conn.status === "connecting";
    // One power button for both directions; while the agent is starting there is nothing to toggle.
    const powerDisabled = isConnecting || activeAgent == null;
    const powerTitle = isConnected
        ? "Stop the agent process"
        : isConnecting
          ? "Starting the agent…"
          : "Start the agent";
    const statusColor =
        conn.status === "connected"
            ? "bg-green-500"
            : conn.status === "connecting"
              ? "bg-yellow-500 animate-pulse"
              : "bg-zinc-500";

    const toggleHistory = () => {
        if (!showHistory && conn.status === "disconnected" && activeAgent != null) {
            void model.warmUp();
        }
        setShowHistory(!showHistory);
    };

    return (
        <>
            <div className="py-1.5 pl-3 pr-1 border-b border-gray-600 flex items-center gap-1.5 min-w-0 shrink-0">
                <AgentSelector
                    title={
                        conn.agentInfo
                            ? `${conn.agentInfo.title ?? conn.agentInfo.name} ${conn.agentInfo.version ?? ""}`
                            : "Agent"
                    }
                />
                <span className={cn("w-2 h-2 rounded-full shrink-0", statusColor)} title={conn.status} />
                <span className="flex-1 min-w-0 truncate text-[12px] text-muted" title={session.title}>
                    {session.title}
                </span>
                <button
                    type="button"
                    className={IconButtonClass}
                    title="New session: choose a workspace first"
                    onClick={() => setShowWorkspaces(!showWorkspaces)}
                >
                    <i className="fa-solid fa-plus" />
                </button>
                <button
                    type="button"
                    className={cn(IconButtonClass, showHistory && "text-accent")}
                    title="Session history"
                    onClick={toggleHistory}
                >
                    <i className="fa-solid fa-clock-rotate-left" />
                </button>
                <button
                    type="button"
                    className={cn(IconButtonClass, showInfo && "text-accent")}
                    title="Agent info"
                    onClick={() => setShowInfo(!showInfo)}
                >
                    <i className="fa-solid fa-circle-info" />
                </button>
                <button
                    type="button"
                    className={IconButtonClass}
                    title="Clear the screen (the session keeps its context)"
                    onClick={() => model.clearTimeline()}
                >
                    <i className="fa-solid fa-eraser" />
                </button>
                <button
                    type="button"
                    disabled={powerDisabled}
                    className={cn(IconButtonClass, isConnected && "text-green-500 hover:text-green-400")}
                    title={powerTitle}
                    onClick={() => (isConnected ? model.disconnect() : model.warmUp())}
                >
                    <i className={cn("fa-solid", isConnecting ? "fa-spinner fa-spin" : "fa-power-off")} />
                </button>
                <button type="button" className={IconButtonClass} title="Configure agents" onClick={openAgentSettings}>
                    <i className="fa-solid fa-gear" />
                </button>
            </div>
            {showInfo && <AgentInfo />}
            <WorkspaceBar active={showWorkspaces} onClick={() => setShowWorkspaces(!showWorkspaces)} />
            {showWorkspaces && <WorkspacePicker onClose={() => setShowWorkspaces(false)} />}
            {showHistory && <SessionHistory onClose={() => setShowHistory(false)} />}
        </>
    );
});
AgentHeader.displayName = "AgentHeader";
