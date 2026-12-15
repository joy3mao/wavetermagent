// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 依赖 AgentModel 的 cwdAtom、sessionCwdAtom、sessionIdAtom、sessionListAtom 与 newSessionIn/getTerminalCwd/getCwd；依赖 acp-reducer 的 workspaceCandidates
 * [OUTPUT]: 导出 WorkspaceBar（常驻的当前工作区）与 WorkspacePicker（选择工作区并开始新会话）
 * [POS]: agentpanel 的工作区界面。工作区即会话的工作目录。新会话必须从 WorkspacePicker 选定目录后才开始；打开历史会话时 AgentModel 把工作区切到该会话的目录，WorkspaceBar 随之更新
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import { cn } from "@/util/util";
import { useAtomValue } from "jotai";
import { memo, useEffect, useMemo, useRef, useState } from "react";
import { workspaceCandidates, type WorkspaceCandidate } from "./acp-reducer";
import { completeDirInput, completionBaseDir, listSubdirectories } from "./agent-fileopen";
import { AgentModel } from "./agent-model";

const SuggestDelayMs = 150;

const SourceLabels: Record<WorkspaceCandidate["source"], string> = {
    current: "current",
    terminal: "focused terminal",
    recent: "earlier session",
};

function dirName(path: string): string {
    return path.split("/").filter(Boolean).pop() ?? path;
}

type WorkspaceBarProps = { active: boolean; onClick: () => void };

export const WorkspaceBar = memo(({ active, onClick }: WorkspaceBarProps) => {
    const model = AgentModel.getInstance();
    const sessionCwd = useAtomValue(model.sessionCwdAtom);
    // subscribed so the bar follows a workspace chosen before any session exists
    const chosen = useAtomValue(model.cwdAtom);
    const path = sessionCwd ?? chosen ?? model.getCwd();
    return (
        <div
            className={cn(
                "flex items-center gap-2 px-3 py-1 border-b border-gray-600 text-[12px] cursor-pointer hover:bg-zinc-800/60 shrink-0",
                active && "bg-zinc-800/60"
            )}
            title={`Workspace: ${path}\nClick to start a session in another workspace`}
            onClick={onClick}
        >
            <i className="fa-solid fa-folder-open text-muted shrink-0" />
            <span className="text-primary shrink-0">{dirName(path)}</span>
            <span className="flex-1 min-w-0 truncate font-mono text-[11px] text-muted">{path}</span>
            <i className={cn("fa-solid text-[9px] text-muted", active ? "fa-chevron-up" : "fa-chevron-down")} />
        </div>
    );
});
WorkspaceBar.displayName = "WorkspaceBar";

export const WorkspacePicker = memo(({ onClose }: { onClose: () => void }) => {
    const model = AgentModel.getInstance();
    const sessions = useAtomValue(model.sessionListAtom);
    const sessionCwd = useAtomValue(model.sessionCwdAtom);
    const [custom, setCustom] = useState("");
    const [suggestions, setSuggestions] = useState<string[]>([]);
    const [activeIdx, setActiveIdx] = useState(-1);
    const inputRef = useRef<HTMLInputElement>(null);
    const listRef = useRef<HTMLDivElement>(null);

    // Keeps the highlighted suggestion in view while the arrow keys move through a list taller than its box.
    useEffect(() => {
        if (activeIdx < 0) {
            return;
        }
        listRef.current?.querySelector(`[data-idx="${activeIdx}"]`)?.scrollIntoView({ block: "nearest" });
    }, [activeIdx]);

    // earlier sessions supply the recent workspaces
    useEffect(() => {
        if (sessions == null) {
            model.refreshSessionList();
        }
    }, [sessions, model]);

    const candidates = useMemo(
        () => workspaceCandidates(sessionCwd ?? model.getCwd(), model.getTerminalCwd(), sessions),
        [sessionCwd, sessions, model]
    );

    // Suggests directories as the user types. Each lookup is debounced, and a result
    // that arrives after the text has changed again is dropped.
    useEffect(() => {
        if (custom.trim() === "") {
            setSuggestions([]);
            return;
        }
        let stale = false;
        const timer = setTimeout(async () => {
            const names = await listSubdirectories(completionBaseDir(custom, model.getCwd()));
            if (!stale) {
                setSuggestions(completeDirInput(custom, names).matches);
                setActiveIdx(-1);
            }
        }, SuggestDelayMs);
        return () => {
            stale = true;
            clearTimeout(timer);
        };
    }, [custom, model]);

    const pickSuggestion = (name: string) => {
        setCustom(custom.slice(0, custom.lastIndexOf("/") + 1) + name + "/");
        inputRef.current?.focus();
    };

    const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
        if (e.nativeEvent.isComposing) {
            return;
        }
        if ((e.key === "ArrowDown" || e.key === "ArrowUp") && suggestions.length > 0) {
            e.preventDefault();
            const delta = e.key === "ArrowDown" ? 1 : -1;
            setActiveIdx(
                (activeIdx + delta + suggestions.length + (activeIdx === -1 && delta === -1 ? 1 : 0)) %
                    suggestions.length
            );
            return;
        }
        if (e.key === "Escape" && suggestions.length > 0) {
            e.preventDefault();
            setSuggestions([]);
            return;
        }
        if (e.key !== "Enter") {
            return;
        }
        // Enter takes the highlighted suggestion; with none highlighted it starts the session
        if (activeIdx >= 0 && activeIdx < suggestions.length) {
            pickSuggestion(suggestions[activeIdx]);
            return;
        }
        start(custom);
    };

    const start = (dir: string) => {
        if (dir.trim() === "") {
            return;
        }
        onClose();
        model.newSessionIn(dir.trim());
    };

    return (
        <div className="border-b border-gray-600 bg-zinc-900/60 shrink-0">
            <div className="px-3 pt-1.5 text-[11px] text-muted">Start a new session in a workspace</div>
            <div className="max-h-52 overflow-y-auto py-1">
                {candidates.map((candidate) => (
                    <div
                        key={candidate.path}
                        className="flex items-center gap-2 px-3 py-1 text-[12px] cursor-pointer hover:bg-zinc-800"
                        title={candidate.path}
                        onClick={() => start(candidate.path)}
                    >
                        <i className="fa-solid fa-folder text-muted shrink-0" />
                        <span className="text-primary shrink-0">{dirName(candidate.path)}</span>
                        <span className="flex-1 min-w-0 truncate font-mono text-[11px] text-muted">
                            {candidate.path}
                        </span>
                        <span className="text-[10px] text-muted shrink-0">{SourceLabels[candidate.source]}</span>
                    </div>
                ))}
            </div>
            {suggestions.length > 0 && (
                <div
                    ref={listRef}
                    className="mx-3 mb-1 max-h-32 overflow-y-auto rounded border border-zinc-700 bg-zinc-900"
                >
                    {suggestions.map((name, idx) => (
                        <div
                            key={name}
                            data-idx={idx}
                            className={cn(
                                "px-2 py-0.5 font-mono text-[11px] cursor-pointer",
                                idx === activeIdx ? "bg-accent/20 text-primary" : "text-secondary hover:bg-zinc-800"
                            )}
                            onMouseDown={(e) => {
                                e.preventDefault();
                                pickSuggestion(name);
                            }}
                        >
                            {name}/
                        </div>
                    ))}
                </div>
            )}
            <div className="flex items-center gap-2 px-3 pb-2">
                <input
                    ref={inputRef}
                    type="text"
                    className="flex-1 min-w-0 h-7 px-2 bg-zinc-800 border border-zinc-600 rounded font-mono text-[11px] text-primary focus:outline-none focus:border-accent"
                    value={custom}
                    placeholder="Another directory, for example ~/projects/app"
                    onChange={(e) => setCustom(e.target.value)}
                    onKeyDown={handleKeyDown}
                />
                <button
                    type="button"
                    disabled={custom.trim() === ""}
                    className={cn(
                        "h-7 px-2.5 rounded text-[12px] border-0 transition-colors",
                        custom.trim() === ""
                            ? "bg-zinc-700 text-muted"
                            : "bg-accent/80 text-primary hover:bg-accent cursor-pointer"
                    )}
                    onClick={() => start(custom)}
                >
                    Start
                </button>
            </div>
        </div>
    );
});
WorkspacePicker.displayName = "WorkspacePicker";
