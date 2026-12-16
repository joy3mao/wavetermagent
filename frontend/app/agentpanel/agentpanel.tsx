// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 依赖 AgentModel 单例；依赖 jotaiStore 的 globalStore（错误条的关闭）；依赖同级的 AgentHeader、AgentMessages、AgentRequests、AgentInput；依赖 FocusManager 的 "waveai" 焦点类型与 tab 边框配色
 * [OUTPUT]: 导出 AgentPanel 组件
 * [POS]: agentpanel 的根组件，占据工作区右侧面板槽位（workspace.tsx 与 builder-workspace.tsx 挂载它）。负责焦点捕获、文件拖放、右键菜单与子区域编排
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import { useTabBackground } from "@/app/block/blockutil";
import { ErrorBoundary } from "@/app/element/errorboundary";
import { ContextMenuModel } from "@/app/store/contextmenu";
import { atoms, getSettingsKeyAtom } from "@/app/store/global";
import { globalStore } from "@/app/store/jotaiStore";
import { useTabModelMaybe } from "@/app/store/tab-model";
import { useWaveEnv } from "@/app/waveenv/waveenv";
import { isMacOS } from "@/util/platformutil";
import { cn, fireAndForget } from "@/util/util";
import { useAtomValue } from "jotai";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useDrop } from "react-dnd";
import { waveAIHasSelection } from "./agent-focus-utils";
import { AgentModel } from "./agent-model";
import { AgentHeader } from "./agentheader";
import { AgentIcon } from "./agenticon";
import { AgentInput } from "./agentinput";
import { AgentMessages } from "./agentmessages";
import { AgentAuthPrompt, AgentPlan, AgentRequests } from "./agentrequests";

const PanelBlockMask = memo(() => {
    return (
        <div
            className="absolute top-0 left-0 right-0 bottom-0 border-1 border-transparent pointer-events-auto select-none p-0.5"
            style={{ borderRadius: "var(--block-border-radius)", zIndex: "var(--zindex-block-mask-inner)" }}
        >
            <div
                className="w-full mt-[44px] h-[calc(100%-44px)] flex items-center justify-center"
                style={{ backgroundColor: "rgb(from var(--block-bg-color) r g b / 50%)" }}
            >
                <div className="font-bold opacity-70 mt-[-25%] text-[60px]">0</div>
            </div>
        </div>
    );
});
PanelBlockMask.displayName = "PanelBlockMask";

const DragOverlay = memo(() => {
    return (
        <div className="absolute inset-0 bg-accent/20 border-2 border-dashed border-accent rounded-lg flex items-center justify-center z-10 p-4 pointer-events-none">
            <div className="text-accent text-center">
                <i className="fa fa-upload text-3xl mb-2" />
                <div className="text-lg font-semibold">Drop files to attach</div>
            </div>
        </div>
    );
});
DragOverlay.displayName = "DragOverlay";

const WelcomeMessage = memo(() => {
    const model = AgentModel.getInstance();
    const agent = useAtomValue(model.activeAgentAtom);
    const modKey = isMacOS() ? "⌘" : "Alt";
    return (
        <div className="flex-1 min-h-0 overflow-y-auto p-4 text-secondary">
            <div className="text-center mt-6">
                <AgentIcon agent={agent} sizePx={36} className="mb-2" />
                <p className="text-lg font-bold text-primary">
                    {agent ? agent["display:name"] || agent.id : "No agent enabled"}
                </p>
            </div>
            <div className="mt-4 max-w-md mx-auto text-sm space-y-2">
                {agent ? (
                    <>
                        {agent.type === "claude" ? (
                            <p>
                                This panel drives the Claude Code CLI installed on this machine (
                                <code className="font-mono text-[12px]">{agent.cmd || "claude"}</code>). Sessions share
                                their history with Claude Code in the terminal.
                            </p>
                        ) : (
                            <p>
                                This panel talks to coding agents over the Agent Client Protocol. The agent runs as a
                                local process:{" "}
                                <code className="font-mono text-[12px]">
                                    {agent.cmd} {agent["cmd:args"]}
                                </code>
                            </p>
                        )}
                        <p>Send a message to start a session in the working directory of the focused terminal.</p>
                        <p className="text-[12px] text-muted">
                            {modKey}+Shift+A toggles this panel. Type / to list the agent's commands.
                        </p>
                    </>
                ) : (
                    <p>
                        No agent is enabled. Use the gear button above to enable one, or to add an agent with an ID, a
                        name, a command path, and arguments. Claude Code is enabled by default once the claude CLI is
                        installed on this machine.
                    </p>
                )}
            </div>
        </div>
    );
});
WelcomeMessage.displayName = "WelcomeMessage";

const ErrorStrip = memo(() => {
    const model = AgentModel.getInstance();
    const error = useAtomValue(model.errorAtom);
    const stderr = useAtomValue(model.stderrAtom);
    const [showLog, setShowLog] = useState(false);
    if (error == null) {
        return null;
    }
    return (
        <div className="mx-2 mb-2 px-2 py-1 rounded border border-red-600/60 bg-red-500/10 text-[12px] text-red-300 shrink-0">
            <div className="flex items-start gap-2">
                <span className="flex-1 break-words whitespace-pre-wrap">{error}</span>
                {stderr.length > 0 && (
                    <button
                        type="button"
                        className="cursor-pointer underline bg-transparent border-0 p-0 text-red-300"
                        onClick={() => setShowLog(!showLog)}
                    >
                        log
                    </button>
                )}
                <button
                    type="button"
                    title="Dismiss"
                    className="shrink-0 cursor-pointer bg-transparent border-0 p-0 text-red-300 hover:text-red-100"
                    onClick={() => {
                        // the message stays until it is dismissed: an RPC timeout has no follow-up that clears it
                        globalStore.set(model.errorAtom, null);
                        setShowLog(false);
                    }}
                >
                    <i className="fa-solid fa-xmark text-[11px]" />
                </button>
            </div>
            {showLog && (
                <pre className="m-0 mt-1 max-h-40 overflow-auto font-mono text-[11px] whitespace-pre-wrap break-all opacity-80">
                    {stderr.join("\n")}
                </pre>
            )}
        </div>
    );
});
ErrorStrip.displayName = "ErrorStrip";

function handlePanelContextMenu(e: React.MouseEvent) {
    e.preventDefault();
    e.stopPropagation();
    const model = AgentModel.getInstance();
    const menu: ContextMenuItem[] = [];
    if (waveAIHasSelection()) {
        menu.push({ role: "copy" }, { type: "separator" });
    }
    menu.push({ label: "Clear Screen", click: () => model.clearTimeline() });
    menu.push({ label: "Stop Agent Process", click: () => fireAndForget(() => model.disconnect()) });
    ContextMenuModel.getInstance().showContextMenu(menu, e);
}

const AgentPanelInner = memo(({ roundTopLeft }: { roundTopLeft: boolean }) => {
    const model = AgentModel.getInstance();
    const containerRef = useRef<HTMLDivElement>(null);
    const [isDragOver, setIsDragOver] = useState(false);
    const waveEnv = useWaveEnv();
    const tabModel = useTabModelMaybe();
    const isLayoutMode = useAtomValue(atoms.controlShiftDelayAtom);
    const showOverlayBlockNums = useAtomValue(getSettingsKeyAtom("app:showoverlayblocknums")) ?? true;
    const focusFollowsCursorMode = useAtomValue(getSettingsKeyAtom("app:focusfollowscursor")) ?? "off";
    const isFocused = useAtomValue(model.isFocusedAtom);
    const isPanelVisible = useAtomValue(model.panelVisibleAtom);
    const sessionId = useAtomValue(model.sessionIdAtom);
    const isChatEmpty = useAtomValue(model.isChatEmptyAtom);
    const activeAgentId = useAtomValue(model.activeAgentAtom)?.id;

    const agentsConfig = useAtomValue(atoms.fullConfigAtom)?.agents;

    // Enabling, disabling or editing an agent in the settings changes which agents are usable.
    useEffect(() => {
        fireAndForget(() => model.refreshAgentStatus());
    }, [agentsConfig, model]);

    // Depends on visibility and agent only: stopping the agent by hand must not start it again.
    useEffect(() => {
        if (isPanelVisible && activeAgentId != null) {
            fireAndForget(() => model.warmUp());
        }
    }, [isPanelVisible, activeAgentId, model]);
    const [tabBorderColor, tabActiveBorderColor] = useTabBackground(waveEnv, tabModel?.tabId);

    const [{ isOver, canDrop }, drop] = useDrop(
        () => ({
            accept: "FILE_ITEM",
            drop: (dragged: DraggedFile) => {
                const path = dragged.uri.replace(/^wsh:\/\/local/, "");
                model.addFilePath(path, dragged.relName);
            },
            collect: (monitor) => ({ isOver: monitor.isOver(), canDrop: monitor.canDrop() }),
        }),
        [model]
    );

    useEffect(() => {
        if (containerRef.current) {
            drop(containerRef.current);
        }
    }, [drop]);

    const handleDragOver = (e: React.DragEvent) => {
        if (!e.dataTransfer.types.includes("Files")) {
            return;
        }
        e.preventDefault();
        setIsDragOver(true);
    };

    const handleDragLeave = (e: React.DragEvent) => {
        if (!containerRef.current?.contains(e.relatedTarget as Node)) {
            setIsDragOver(false);
        }
    };

    const handleDrop = (e: React.DragEvent) => {
        if (!e.dataTransfer.types.includes("Files")) {
            return;
        }
        e.preventDefault();
        setIsDragOver(false);
        const files = Array.from(e.dataTransfer.files);
        fireAndForget(async () => {
            for (const file of files) {
                await model.addFile(file);
            }
        });
    };

    const handleFocusCapture = useCallback(() => model.requestPanelFocus(), [model]);

    const handlePointerEnter = useCallback(
        (event: React.PointerEvent<HTMLDivElement>) => {
            if (focusFollowsCursorMode !== "on") return;
            if (event.pointerType === "touch" || event.buttons > 0) return;
            if (isFocused) return;
            model.focusInput();
        },
        [focusFollowsCursorMode, isFocused, model]
    );

    const handleClick = (e: React.MouseEvent) => {
        const target = e.target as HTMLElement;
        if (target.closest('button, a, input, textarea, select, label, [role="button"], [tabindex]')) {
            return;
        }
        if (waveAIHasSelection()) {
            model.requestPanelFocus();
            return;
        }
        // deferred so a selection made by this same click is visible to the check
        setTimeout(() => {
            if (!waveAIHasSelection()) {
                model.focusInput();
            }
        }, 0);
    };

    const borderColor = isFocused ? (tabActiveBorderColor ?? null) : (tabBorderColor ?? null);

    return (
        <div
            ref={containerRef}
            data-waveai-panel="true"
            className={cn(
                "@container bg-zinc-900/70 flex flex-col relative",
                model.inBuilder ? "mt-0 h-full" : "mt-1 h-[calc(100%-4px)]",
                isFocused && !borderColor ? "border-2 border-accent" : "border-2 border-transparent"
            )}
            style={{
                borderTopLeftRadius: roundTopLeft ? 10 : 0,
                borderTopRightRadius: model.inBuilder ? 0 : 10,
                borderBottomRightRadius: model.inBuilder ? 0 : 10,
                borderBottomLeftRadius: 10,
                borderColor: borderColor ?? undefined,
            }}
            onFocusCapture={handleFocusCapture}
            onPointerEnter={handlePointerEnter}
            onDragOver={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            onClick={handleClick}
            inert={!isPanelVisible ? true : undefined}
        >
            {(isDragOver || (isOver && canDrop)) && <DragOverlay />}
            {isLayoutMode && showOverlayBlockNums && <PanelBlockMask />}
            <AgentHeader />
            <div className="flex-1 flex flex-col min-h-0">
                {isChatEmpty ? <WelcomeMessage /> : <AgentMessages key={JSON.stringify([activeAgentId, sessionId])} onContextMenu={handlePanelContextMenu} />}
                <ErrorStrip />
                <AgentAuthPrompt />
                <AgentPlan />
                <AgentRequests />
                <AgentInput />
            </div>
        </div>
    );
});
AgentPanelInner.displayName = "AgentPanelInner";

export function AgentPanel({ roundTopLeft }: { roundTopLeft: boolean }) {
    return (
        <ErrorBoundary>
            <AgentPanelInner roundTopLeft={roundTopLeft} />
        </ErrorBoundary>
    );
}
