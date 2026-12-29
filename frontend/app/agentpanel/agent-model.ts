// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 依赖 RpcApi 的 Acp*Command 与 wps 的 "acp:update" 事件；依赖 ./acp-reducer 折叠 session/update；依赖 fullConfigAtom 的 agents 配置和按标签页保存的会话入口
 * [OUTPUT]: 导出 AgentModel 单例及 AgentEntry 类型。历史列表与时间线在接收事件时重建，加载成功后发布。
 * [POS]: agentpanel 的唯一状态源。组件只读它的 atom 并调用它的方法；keymodel、focusManager、term-model、builder 通过 focusInput/appendText 与它交互
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

import { atoms, getApi, getFocusedBlockId, getSettingsKeyAtom } from "@/app/store/global";
import { globalStore } from "@/app/store/jotaiStore";
import { isBuilderWindow } from "@/app/store/windowtype";
import * as WOS from "@/app/store/wos";
import { waveEventSubscribeSingle } from "@/app/store/wps";
import { RpcApi } from "@/app/store/wshclientapi";
import { TabRpcClient } from "@/app/store/wshrpcutil";
import { WorkspaceLayoutModel } from "@/app/workspace/workspace-layout-model";
import { BuilderFocusManager } from "@/builder/store/builder-focusmanager";
import { arrayToBase64 } from "@/util/util";
import * as jotai from "jotai";
import type React from "react";
import { FocusManager } from "../store/focusManager";
import {
    HistoryTimeline,
    appendNotice,
    appendUserMessage,
    applySessionUpdate,
    memoOfSession,
    optionChoices,
    seedSessionState,
    splitConfigOptions,
    type SessionMemo,
} from "./acp-reducer";
import {
    makeEmptySessionState,
    type AcpAgentCapabilities,
    type AcpAuthMethod,
    type AcpAvailableCommand,
    type AcpContentBlock,
    type AcpPendingRequest,
    type AcpSessionInfo,
    type AgentRateLimits,
    type SessionState,
} from "./acptypes";
import { AgentIconColors, getAgentIconColor } from "./agent-colors";
import { resolveLocalPath, statLocalPath } from "./agent-fileopen";
import { AgentSessionStorage, type SavedSession } from "./agent-session-storage";

// The first start of an npx-launched agent downloads it (several hundred MB for Claude Code).
// Timing out mid-install kills npx and leaves a corrupt cache, so the limit is far above any real install.
const ConnectTimeoutMs = 30 * 60 * 1000;
const CallTimeoutMs = 120000;
const AuthRequiredCode = "acp error -32000";
const MaxStderrLines = 50;
const AutomaticAgentIconColors = [...Object.values(AgentIconColors), "#a3e635", "#f472b6", "#818cf8"];

const StopReasonNotices: Record<string, string> = {
    max_tokens: "Stopped: the model reached its token limit.",
    max_turn_requests: "Stopped: the agent reached its request limit for one turn.",
    refusal: "The agent refused to continue.",
    cancelled: "Cancelled.",
};

// `available` is the backend's verdict: enabled in the config, and for Claude Code also installed.
export type AgentEntry = AcpAgentConfigType & {
    id: string;
    available?: boolean;
    installed?: boolean;
    iconColor?: string;
};

const AgentStatusTimeoutMs = 20000;

export type AgentConnState = {
    status: "disconnected" | "connecting" | "connected";
    connId?: string;
    agentId?: string;
    capabilities?: AcpAgentCapabilities;
    agentInfo?: { name?: string; title?: string; version?: string };
    authMethods?: AcpAuthMethod[];
};

export class AgentModel {
    private static instance: AgentModel | null = null;

    inBuilder: boolean;
    inputRef: React.RefObject<HTMLTextAreaElement> = { current: null };
    unsubscribeEvents: () => void = null;
    // Events for a session that session/new has not returned yet. An agent may send updates
    // (its command list, for one) alongside the response, before the session id is known here.
    earlyEvents: AcpEvent[] = null;
    private historyLoad: { sessionId: string; events: AcpEvent[]; timeline: HistoryTimeline } = null;
    // The in-flight session creation, shared so a prompt sent during warm-up joins it instead of starting a second session.
    sessionInit: Promise<void> = null;
    private firstSessionPage: { generation: number; request: Promise<void> } | null = null;
    private connectionInit: Promise<AgentConnState> = null;
    private opening: Promise<CommandAcpConnectRtnData> = null;
    private closingId: Promise<string> = null;
    private closing: Promise<void> = null;
    private unsubscribeAgentSelection: () => void;
    private readonly sessionStorage: AgentSessionStorage;
    private startupSession: SavedSession;
    private agentGeneration = 0;
    // Bumped whenever the panel leaves its session; lets a slow session/new notice it was overtaken.
    sessionEpoch = 0;
    sessionMemos = new Map<string, SessionMemo>();
    lastCommands: AcpAvailableCommand[] = [];
    // Guards the queue pump against overlapping runs; the pump loops until the queue is empty or a turn runs.
    private pumping = false;

    selectedAgentIdAtom = jotai.atom(null) as jotai.PrimitiveAtom<string>;
    connAtom: jotai.PrimitiveAtom<AgentConnState> = jotai.atom<AgentConnState>({ status: "disconnected" });
    rateLimitsAtom = jotai.atom(null) as jotai.PrimitiveAtom<AgentRateLimits>;
    sessionIdAtom = jotai.atom(null) as jotai.PrimitiveAtom<string>;
    sessionAtom: jotai.PrimitiveAtom<SessionState> = jotai.atom(makeEmptySessionState());
    isStreamingAtom: jotai.PrimitiveAtom<boolean> = jotai.atom(false);
    isBusyAtom: jotai.PrimitiveAtom<boolean> = jotai.atom(false);
    pendingRequestsAtom: jotai.PrimitiveAtom<AcpPendingRequest[]> = jotai.atom([]);
    inputAtom: jotai.PrimitiveAtom<string> = jotai.atom("");
    attachmentsAtom: jotai.PrimitiveAtom<AcpContentBlock[]> = jotai.atom([]);
    // Prompts accepted while a turn was running. They leave one at a time, oldest first, as each turn ends.
    queuedPromptsAtom: jotai.PrimitiveAtom<AcpContentBlock[][]> = jotai.atom([]);
    // What the input has sent, newest last. Arrow keys walk it; only the input is rendered, so this
    // needs no atom — navigation simply writes inputAtom.
    inputHistory: string[] = [];
    private historyIndex = -1; // -1 = the line the user is typing
    private historyDraft = "";
    errorAtom = jotai.atom(null) as jotai.PrimitiveAtom<string>;
    authRequiredAtom: jotai.PrimitiveAtom<boolean> = jotai.atom(false);
    cwdAtom = jotai.atom(null) as jotai.PrimitiveAtom<string>;
    agentStatusAtom = jotai.atom(null) as jotai.PrimitiveAtom<{ [key: string]: AcpAgentStatus }>;
    sessionListAtom = jotai.atom(null) as jotai.PrimitiveAtom<AcpSessionInfo[]>;
    sessionListCursorAtom = jotai.atom(null) as jotai.PrimitiveAtom<string>;
    // The directory the current session runs in. It differs from getCwd() after reopening a session of another project.
    sessionCwdAtom = jotai.atom(null) as jotai.PrimitiveAtom<string>;
    stderrAtom: jotai.PrimitiveAtom<string[]> = jotai.atom([]);

    agentsAtom!: jotai.Atom<AgentEntry[]>;
    activeAgentAtom!: jotai.Atom<AgentEntry>;
    isChatEmptyAtom!: jotai.Atom<boolean>;
    isFocusedAtom!: jotai.Atom<boolean>;
    panelVisibleAtom!: jotai.Atom<boolean>;

    private constructor() {
        this.inBuilder = isBuilderWindow();
        const tabId = this.inBuilder ? null : globalStore.get(atoms.staticTabId);
        this.sessionStorage = new AgentSessionStorage(tabId);
        this.startupSession = this.sessionStorage.read();
        const initialAgent = this.startupSession?.agentId;
        this.agentsAtom = jotai.atom((get) => {
            const agents = get(atoms.fullConfigAtom)?.agents ?? {};
            return (
                Object.entries(agents)
                    .filter(([_, config]) => !config["display:hidden"])
                    // Allocate colors by ID so changing the display order or connection status keeps each color.
                    .sort(([leftId], [rightId]) => leftId.localeCompare(rightId))
                    .map(([id, config], index) => {
                        const status = get(this.agentStatusAtom)?.[id];
                        // until the backend answers, trust an explicit setting and hold Claude Code back
                        const available = config.enabled ?? status?.enabled ?? config.type !== "claude";
                        const iconColor =
                            getAgentIconColor(config["display:iconcolor"]) ??
                            AutomaticAgentIconColors[index % AutomaticAgentIconColors.length];
                        return { ...config, id, available, installed: status?.installed, iconColor };
                    })
                    .sort((a, b) => (a["display:order"] ?? 0) - (b["display:order"] ?? 0))
            );
        });
        this.activeAgentAtom = jotai.atom((get) => {
            const agents = get(this.agentsAtom);
            const wanted =
                get(this.selectedAgentIdAtom) ?? (tabId ? initialAgent : get(getSettingsKeyAtom("acp:defaultagent")));
            const usable = agents.filter((agent) => agent.available);
            return usable.find((agent) => agent.id === wanted) ?? usable[0];
        });
        this.isChatEmptyAtom = jotai.atom((get) => get(this.sessionAtom).items.length === 0);
        this.isFocusedAtom = jotai.atom((get) => {
            if (this.inBuilder) {
                return get(BuilderFocusManager.getInstance().focusType) === "waveai";
            }
            return get(FocusManager.getInstance().focusType) === "waveai";
        });
        this.panelVisibleAtom = jotai.atom((get) => {
            if (this.inBuilder) {
                return true;
            }
            return get(WorkspaceLayoutModel.getInstance().panelVisibleAtom);
        });
        this.unsubscribeAgentSelection = globalStore.sub(this.activeAgentAtom, () => {
            const owner = globalStore.get(this.connAtom).agentId;
            if (owner != null && owner !== globalStore.get(this.activeAgentAtom)?.id) {
                void this.disconnect().catch((err) => globalStore.set(this.errorAtom, String(err)));
            }
        });
    }

    static getInstance(): AgentModel {
        if (!AgentModel.instance) {
            AgentModel.instance = new AgentModel();
        }
        return AgentModel.instance;
    }

    static resetInstance(): void {
        AgentModel.instance?.unsubscribeAgentSelection();
        AgentModel.instance = null;
    }

    // ---------------------------------------------------------------- focus + input

    requestPanelFocus() {
        if (this.inBuilder) {
            BuilderFocusManager.getInstance().setWaveAIFocused();
            return;
        }
        FocusManager.getInstance().requestWaveAIFocus();
    }

    focusInput() {
        if (!this.inBuilder && !WorkspaceLayoutModel.getInstance().getAIPanelVisible()) {
            WorkspaceLayoutModel.getInstance().setAIPanelVisible(true);
        }
        this.inputRef.current?.focus();
    }

    hasNonEmptyInput(): boolean {
        return globalStore.get(this.inputAtom).trim().length > 0;
    }

    appendText(text: string, newLine?: boolean) {
        let input = globalStore.get(this.inputAtom);
        if (input.length > 0 && newLine && !input.endsWith("\n")) {
            input += "\n";
        }
        if (input.length > 0 && !newLine && !input.endsWith(" ") && !input.endsWith("\n")) {
            input += " ";
        }
        globalStore.set(this.inputAtom, input + text);
    }

    // ---------------------------------------------------------------- input history

    private recordInputHistory(text: string) {
        this.historyIndex = -1;
        this.historyDraft = "";
        if (text === "" || this.inputHistory[this.inputHistory.length - 1] === text) {
            return;
        }
        this.inputHistory.push(text);
    }

    // Arrow up: the last prompt, then older ones. The half-written line is set aside and comes back on the way down.
    historyPrev(): boolean {
        if (this.historyIndex === -1) {
            if (this.inputHistory.length === 0) {
                return false;
            }
            this.historyDraft = globalStore.get(this.inputAtom);
            this.historyIndex = this.inputHistory.length - 1;
        } else if (this.historyIndex > 0) {
            this.historyIndex--;
        } else {
            return false;
        }
        globalStore.set(this.inputAtom, this.inputHistory[this.historyIndex]);
        return true;
    }

    // Arrow down: forward through the history, then back to the line that was being typed.
    historyNext(): boolean {
        if (this.historyIndex === -1) {
            return false;
        }
        if (this.historyIndex < this.inputHistory.length - 1) {
            this.historyIndex++;
            globalStore.set(this.inputAtom, this.inputHistory[this.historyIndex]);
            return true;
        }
        this.historyIndex = -1;
        globalStore.set(this.inputAtom, this.historyDraft);
        return true;
    }

    // True while the arrows are walking the history instead of the text.
    isBrowsingHistory(): boolean {
        return this.historyIndex !== -1;
    }

    // The history belongs to the agent process that was running: closing it forgets what was typed.
    clearInputHistory() {
        this.inputHistory = [];
        this.historyIndex = -1;
        this.historyDraft = "";
    }

    // The directory new terminals and file browsers should open in, or null when the agent is not in use.
    getWorkingDirForNewBlocks(): string {
        const hasSession = globalStore.get(this.sessionIdAtom) != null;
        if (!hasSession || !globalStore.get(this.panelVisibleAtom)) {
            return null;
        }
        return globalStore.get(this.sessionCwdAtom);
    }

    // The base for resolving the paths an agent mentions: the session's own directory.
    getSessionCwd(): string {
        return globalStore.get(this.sessionCwdAtom) ?? this.getCwd();
    }

    // The directory of the focused local terminal, or null when there is none.
    getTerminalCwd(): string {
        const blockId = this.inBuilder ? null : getFocusedBlockId();
        if (!blockId) {
            return null;
        }
        const block = globalStore.get(WOS.getWaveObjectAtom<Block>(WOS.makeORef("block", blockId)));
        const blockCwd = block?.meta?.["cmd:cwd"];
        if (!blockCwd || block?.meta?.connection) {
            return null;
        }
        return blockCwd.startsWith("~") ? getApi().getHomeDir() + blockCwd.slice(1) : blockCwd;
    }

    // The workspace a new session starts in: the one the user chose, else the focused terminal's directory, else home.
    getCwd(): string {
        return globalStore.get(this.cwdAtom) || this.getTerminalCwd() || getApi().getHomeDir();
    }

    // Starts a new session in a workspace the user picked. The directory is checked first:
    // an agent given a missing directory fails in ways that do not name the cause.
    newSessionIn(dir: string) {
        return this.run(async () => {
            const path = resolveLocalPath(dir, this.getCwd());
            const info = await statLocalPath(path);
            if (info == null || info.notfound || !info.isdir) {
                throw new Error(`Not a directory: ${path}`);
            }
            await this.sessionInit?.catch(() => {});
            await this.closeCurrentSession();
            this.startupSession = null;
            globalStore.set(this.cwdAtom, path);
            this.resetSession();
            await this.ensureSession();
        });
    }

    async addFile(file: File) {
        const caps = globalStore.get(this.connAtom).capabilities?.promptCapabilities;
        const path = getApi().getPathForFile(file);
        const uri = path ? "file://" + path : file.name;
        let block: AcpContentBlock;
        if (file.type.startsWith("image/") && caps?.image) {
            const data = arrayToBase64(new Uint8Array(await file.arrayBuffer()));
            block = { type: "image", data, mimeType: file.type, uri };
        } else if (file.type.startsWith("audio/") && caps?.audio) {
            const data = arrayToBase64(new Uint8Array(await file.arrayBuffer()));
            block = { type: "audio", data, mimeType: file.type };
        } else if (path) {
            block = { type: "resource_link", uri, name: file.name, mimeType: file.type || undefined, size: file.size };
        } else if (caps?.embeddedContext) {
            block = {
                type: "resource",
                resource: { uri, mimeType: file.type || "text/plain", text: await file.text() },
            };
        } else {
            block = { type: "text", text: `File ${file.name}:\n\`\`\`\n${await file.text()}\n\`\`\`` };
        }
        globalStore.set(this.attachmentsAtom, [...globalStore.get(this.attachmentsAtom), block]);
    }

    addFilePath(path: string, name: string, mimeType?: string) {
        const block: AcpContentBlock = { type: "resource_link", uri: "file://" + path, name, mimeType };
        globalStore.set(this.attachmentsAtom, [...globalStore.get(this.attachmentsAtom), block]);
    }

    removeAttachment(index: number) {
        globalStore.set(
            this.attachmentsAtom,
            globalStore.get(this.attachmentsAtom).filter((_, i) => i !== index)
        );
    }

    // ---------------------------------------------------------------- connection

    updateSession(fn: (state: SessionState) => SessionState) {
        const next = fn(globalStore.get(this.sessionAtom));
        globalStore.set(this.sessionAtom, next);
        const sessionId = globalStore.get(this.sessionIdAtom);
        if (sessionId != null) {
            this.sessionMemos.set(sessionId, memoOfSession(next));
        }
        if (next.commands.length > 0) {
            this.lastCommands = next.commands;
        }
    }

    resetSession() {
        this.sessionEpoch++;
        globalStore.set(this.sessionCwdAtom, null);
        globalStore.set(this.sessionIdAtom, null);
        globalStore.set(this.sessionAtom, makeEmptySessionState());
        globalStore.set(this.pendingRequestsAtom, []);
        // a queued prompt belongs to the session it was typed in, not to the one that replaces it
        globalStore.set(this.queuedPromptsAtom, []);
        globalStore.set(this.isStreamingAtom, false);
        globalStore.set(this.errorAtom, null);
    }

    // Clears the screen: drops what the timeline shows, including notices. The session goes on —
    // the agent still holds the conversation, so nothing here costs it context.
    clearTimeline() {
        this.updateSession((s) => ({ ...s, items: [] }));
        // the error strip sits above the transcript, so a cleared screen should not keep it
        globalStore.set(this.errorAtom, null);
    }

    // Empties the plan/task list shown above the input. The agent owns the conversation, so a later
    // plan update will simply repopulate it; this only clears what the panel currently displays.
    clearPlan() {
        this.updateSession((s) => ({ ...s, plan: [], planMarkdown: null }));
    }

    // Asks the backend which agents are enabled and installed. It runs the login shell once, so the first call is slow.
    async refreshAgentStatus() {
        const status = await RpcApi.AcpAgentStatusCommand(TabRpcClient, { timeout: AgentStatusTimeoutMs }).catch(
            () => null
        );
        if (status != null) {
            globalStore.set(this.agentStatusAtom, status);
        }
    }

    async selectAgent(agentId: string) {
        const target = globalStore.get(this.agentsAtom).find((agent) => agent.id === agentId);
        if (target == null || !target.available) {
            return;
        }
        this.startupSession = null;
        globalStore.set(this.selectedAgentIdAtom, agentId);
        await this.warmUp();
    }

    ensureSession(): Promise<void> {
        if (globalStore.get(this.sessionIdAtom) != null) {
            return Promise.resolve();
        }
        if (this.sessionInit == null) {
            const creation = this.restoreOrCreateSession().finally(() => {
                if (this.sessionInit === creation) {
                    this.sessionInit = null;
                }
            });
            this.sessionInit = creation;
        }
        return this.sessionInit;
    }

    private async restoreOrCreateSession() {
        const saved = this.startupSession;
        this.startupSession = null;
        if (!saved) return this.createSession();

        const epoch = this.sessionEpoch;
        if (globalStore.get(this.agentStatusAtom) == null) await this.refreshAgentStatus();
        if (epoch !== this.sessionEpoch) return;
        if (globalStore.get(this.activeAgentAtom)?.id !== saved.agentId) {
            this.sessionStorage.write(null);
            return this.createSession();
        }
        try {
            await this.loadSession(saved);
            if (globalStore.get(this.sessionIdAtom) != null) return;
        } catch {
            // 启动恢复失败时重建连接。手动加载失败仍保留原会话。
        }
        if (epoch !== this.sessionEpoch) return;
        const closing = this.disconnect();
        const generation = this.agentGeneration;
        globalStore.set(this.cwdAtom, null);
        globalStore.set(this.selectedAgentIdAtom, globalStore.get(this.agentsAtom).find((agent) => agent.available)?.id);
        await this.run(async () => {
            await closing;
            if (generation === this.agentGeneration && globalStore.get(this.activeAgentAtom)) await this.ensureSession();
        });
    }

    private setSessionCwd(cwd: string) {
        globalStore.set(this.sessionCwdAtom, cwd);
        const agentId = globalStore.get(this.connAtom).agentId;
        const sessionId = globalStore.get(this.sessionIdAtom);
        if (agentId && sessionId && cwd) this.sessionStorage.write({ agentId, sessionId, cwd });
    }

    // Connects and opens a session ahead of the first prompt, so commands, modes, and models are ready at once.
    async warmUp() {
        // which agent is active depends on the status, so it must be known before anything starts
        if (globalStore.get(this.agentStatusAtom) == null) {
            await this.refreshAgentStatus();
        }
        if (globalStore.get(this.activeAgentAtom) == null) {
            return;
        }
        await this.run(async () => {
            await this.ensureSession();
            const type = globalStore.get(this.activeAgentAtom)?.type;
            if ((type === "claude" || type === "codex") && globalStore.get(this.sessionIdAtom) != null &&
                globalStore.get(this.sessionListAtom) == null) {
                // 会话就绪后预取历史。打开菜单可以复用同一请求。
                void this.fetchSessionPage(null).catch(() => {});
            }
        });
    }

    async disconnect() {
        this.startupSession = null;
        this.sessionStorage.write(null);
        this.agentGeneration++;
        const conn = globalStore.get(this.connAtom);
        if (conn.connId) this.closingId = Promise.resolve(conn.connId);
        else if (this.opening) this.closingId = this.opening.then(r => r.connid, () => null);
        this.opening = null;
        this.connectionInit = null;
        this.sessionInit = null;
        this.earlyEvents = null;
        this.historyLoad = null;
        this.unsubscribeEvents?.();
        this.unsubscribeEvents = null;
        globalStore.set(this.connAtom, { status: "disconnected" });
        globalStore.set(this.rateLimitsAtom, null);
        globalStore.set(this.authRequiredAtom, false);
        globalStore.set(this.isBusyAtom, false);
        globalStore.set(this.sessionListAtom, null);
        globalStore.set(this.sessionListCursorAtom, null);
        this.resetSession();
        // what was remembered belongs to the agent process that is going away
        this.sessionMemos.clear();
        this.lastCommands = [];
        this.clearInputHistory();
        await this.finishDisconnect();
    }

    private finishDisconnect(): Promise<void> {
        if (!this.closingId) return Promise.resolve();
        if (!this.closing) {
            this.closing = this.closingId.then(async (id) => {
                if (id) await RpcApi.AcpDisconnectCommand(TabRpcClient, id);
                this.closingId = null;
            }).finally(() => { this.closing = null; });
        }
        return this.closing;
    }

    async ensureConnected(): Promise<AgentConnState> {
        if (this.closingId) {
            const generation = this.agentGeneration;
            await this.finishDisconnect();
            if (generation !== this.agentGeneration) throw new Error("Agent connection cancelled.");
        }
        const conn = globalStore.get(this.connAtom);
        if (conn.status === "connected") {
            return conn;
        }
        if (this.connectionInit == null) {
            const attempt = this.connect(() => this.connectionInit === attempt).finally(() => {
                if (this.connectionInit === attempt) {
                    this.connectionInit = null;
                }
            });
            this.connectionInit = attempt;
        }
        return this.connectionInit;
    }

    private async connect(isCurrent: () => boolean): Promise<AgentConnState> {
        const agent = globalStore.get(this.activeAgentAtom);
        if (agent == null) {
            throw new Error("No agent is enabled. Enable or add one in Settings → Agents.");
        }
        // Keep the current agent when settings enable or reorder other entries.
        globalStore.set(this.selectedAgentIdAtom, agent.id);
        globalStore.set(this.connAtom, { status: "connecting", agentId: agent.id });
        globalStore.set(this.stderrAtom, []);
        try {
            this.opening = RpcApi.AcpConnectCommand(
                TabRpcClient,
                { agentid: agent.id },
                { timeout: ConnectTimeoutMs }
            );
            const rtn = await this.opening;
            if (!isCurrent()) {
                throw new Error("Agent connection cancelled.");
            }
            this.opening = null;
            const connected: AgentConnState = {
                status: "connected",
                connId: rtn.connid,
                agentId: agent.id,
                capabilities: rtn.agentcapabilities ?? {},
                agentInfo: rtn.agentinfo,
                authMethods: rtn.authmethods ?? [],
            };
            this.unsubscribeEvents = waveEventSubscribeSingle({
                eventType: "acp:update",
                scope: rtn.connid,
                handler: (event) => {
                    if (globalStore.get(this.connAtom).connId === rtn.connid) {
                        this.handleEvent(event.data);
                    }
                },
            });
            globalStore.set(this.connAtom, connected);
            if (agent.type === "codex") {
                void this.refreshAgentRateLimits();
            }
            return connected;
        } catch (e) {
            if (isCurrent()) {
                globalStore.set(this.connAtom, { status: "disconnected" });
            }
            throw e;
        }
    }

    call(method: string, params: any): Promise<any> {
        const connId = globalStore.get(this.connAtom).connId;
        return RpcApi.AcpCallCommand(TabRpcClient, { connid: connId, method, params }, { timeout: CallTimeoutMs });
    }

    async refreshAgentRateLimits() {
        const { connId } = globalStore.get(this.connAtom);
        if (connId == null) {
            return;
        }
        const previous = globalStore.get(this.rateLimitsAtom);
        const limits = await this.call("account/rateLimits/read", { cwd: this.getCwd() }).catch(() => null);
        if (globalStore.get(this.connAtom).connId === connId && globalStore.get(this.rateLimitsAtom) === previous) {
            globalStore.set(this.rateLimitsAtom, limits ?? previous ?? {});
        }
    }

    // Runs one user-initiated action: surfaces its failure in the panel instead of throwing into React.
    async run(action: () => Promise<void>) {
        const generation = this.agentGeneration;
        globalStore.set(this.errorAtom, null);
        globalStore.set(this.isBusyAtom, true);
        try {
            await action();
        } catch (e) {
            if (generation !== this.agentGeneration) {
                return;
            }
            const message = e?.message ?? String(e);
            if (message.includes(AuthRequiredCode)) {
                globalStore.set(this.authRequiredAtom, true);
            } else {
                globalStore.set(this.errorAtom, message);
            }
        } finally {
            if (generation === this.agentGeneration) {
                globalStore.set(this.isBusyAtom, false);
            }
        }
    }

    handleEvent(event: AcpEvent) {
        if (event == null) {
            return;
        }
        if (event.kind === "closed") {
            this.unsubscribeEvents?.();
            this.unsubscribeEvents = null;
            globalStore.set(this.connAtom, { status: "disconnected" });
            globalStore.set(this.rateLimitsAtom, null);
            globalStore.set(this.isStreamingAtom, false);
            globalStore.set(this.pendingRequestsAtom, []);
            this.clearInputHistory();
            if (globalStore.get(this.sessionIdAtom) != null) {
                this.updateSession((s) =>
                    appendNotice({ ...s, readOnly: false }, "error", "The agent process exited.", this.getStderrTail())
                );
                globalStore.set(this.sessionIdAtom, null);
            }
            return;
        }
        if (event.kind === "stderr") {
            const lines = [...globalStore.get(this.stderrAtom), String(event.payload)];
            globalStore.set(this.stderrAtom, lines.slice(-MaxStderrLines));
            return;
        }
        if (event.kind === "session_update" && event.payload?.sessionUpdate === "rate_limits_update") {
            globalStore.set(this.rateLimitsAtom, event.payload.rateLimits ?? {});
            return;
        }
        if (this.historyLoad && event.sessionid === this.historyLoad.sessionId && event.kind !== "prompt_done") {
            if (event.kind === "session_update" && this.historyLoad.timeline.append(event.payload)) return;
            this.historyLoad.events.push(event);
            return;
        }
        if (event.sessionid !== globalStore.get(this.sessionIdAtom)) {
            this.earlyEvents?.push(event);
            return;
        }
        if (event.kind === "session_update") {
            if (event.payload?.sessionUpdate === "session_info_update" && typeof event.payload.cwd === "string" && event.payload.cwd) {
                this.setSessionCwd(event.payload.cwd);
            }
            this.updateSession((s) => applySessionUpdate(s, event.payload));
            return;
        }
        if (event.kind === "request") {
            const request = {
                requestId: event.requestid,
                method: event.method,
                params: event.payload,
            } as AcpPendingRequest;
            globalStore.set(this.pendingRequestsAtom, [...globalStore.get(this.pendingRequestsAtom), request]);
            return;
        }
        if (event.kind === "prompt_done") {
            this.handlePromptDone(event.payload, event.error);
        }
    }

    getStderrTail(): string {
        return globalStore.get(this.stderrAtom).slice(-8).join("\n") || undefined;
    }

    handlePromptDone(stopReason: string, error: string) {
        globalStore.set(this.isStreamingAtom, false);
        globalStore.set(this.pendingRequestsAtom, []);
        if (!error && stopReason === "end_turn") this.syncCdReply();
        if (error) {
            this.updateSession((s) => appendNotice(s, "error", "Prompt failed", error));
        } else {
            const notice = StopReasonNotices[stopReason];
            if (notice) {
                this.updateSession((s) => appendNotice(s, stopReason === "cancelled" ? "info" : "warning", notice));
            }
        }
        // the loop is over: prompts typed while it ran go out now, oldest first
        this.pumpQueue().catch(() => {});
    }

    private syncCdReply() {
        const items = globalStore.get(this.sessionAtom).items;
        let i = items.length - 1;
        let reply: (typeof items)[number];
        while (i >= 0 && items[i].kind !== "user") {
            if (!reply && items[i].kind === "assistant") reply = items[i];
            i--;
        }
        const user = items[i];
        if (reply?.kind !== "assistant" || user?.kind !== "user" || user.blocks.length !== 1) return;
        const command = user.blocks[0];
        if (command.type !== "text" || !/^\/cd(?:\s|$)/.test(command.text.trim())) return;
        // TinyClaw 通过 /cd 的回执报告已解析的绝对路径。
        const text = reply.blocks.map(block => block.type === "text" ? block.text : "").join("");
        const match = /^## \/cd\s+当前工作区[：:][ \t]*([^\r\n]+)/.exec(text.trim());
        const path = match?.[1].trim();
        if (path && /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(path)) this.setSessionCwd(path);
    }

    // ---------------------------------------------------------------- sessions

    adoptSession(sessionId: string, rsp: any) {
        globalStore.set(this.sessionIdAtom, sessionId);
        this.updateSession((s) => ({
            ...s,
            readOnly: rsp?.readOnly === true,
            modes: rsp?.readOnly ? null : (rsp?.modes ?? s.modes),
            configOptions: rsp?.configOptions ?? s.configOptions,
        }));
        if (globalStore.get(this.activeAgentAtom)?.type === "claude") {
            void this.refreshAgentRateLimits();
        }
    }

    async createSession() {
        const epoch = this.sessionEpoch;
        const conn = await this.ensureConnected();
        if (epoch !== this.sessionEpoch) {
            return;
        }
        const agent = globalStore.get(this.activeAgentAtom);
        const early: AcpEvent[] = [];
        this.earlyEvents = early;
        try {
            const cwd = this.getCwd();
            const rsp = await this.call("session/new", { cwd, mcpServers: agent?.mcpservers ?? [] });
            if (epoch !== this.sessionEpoch) {
                // The user opened another session while this one was being created (typically the
                // warm-up session). Adopting it now would steal the panel from the session they chose.
                if (globalStore.get(this.connAtom).connId === conn.connId) {
                    this.discardSession(rsp.sessionId);
                }
                return;
            }
            globalStore.set(this.authRequiredAtom, false);
            this.adoptSession(rsp.sessionId, rsp);
            this.setSessionCwd(rsp.cwd ?? cwd);
            this.earlyEvents = null;
            early.filter((event) => event.sessionid === rsp.sessionId).forEach((event) => this.handleEvent(event));
        } finally {
            if (this.earlyEvents === early) {
                this.earlyEvents = null;
            }
        }
    }

    discardSession(sessionId: string) {
        if (globalStore.get(this.connAtom).capabilities?.sessionCapabilities?.close == null) {
            return;
        }
        this.call("session/close", { sessionId }).catch(() => {});
    }

    newSession() {
        this.startupSession = null;
        return this.run(async () => {
            await this.sessionInit?.catch(() => {});
            await this.closeCurrentSession();
            this.resetSession();
            await this.ensureSession();
        });
    }

    async closeCurrentSession() {
        const conn = globalStore.get(this.connAtom);
        const sessionId = globalStore.get(this.sessionIdAtom);
        if (conn.status !== "connected" || sessionId == null || conn.capabilities?.sessionCapabilities?.close == null) {
            return;
        }
        await this.call("session/close", { sessionId }).catch(() => {});
    }

    // Lists sessions of every directory: an agent matches the cwd filter exactly, and earlier
    // sessions mostly live in project directories other than the one the panel is in now.
    fetchSessionPage(cursor: string): Promise<void> {
        if (cursor) return this.requestSessionPage(cursor);
        const generation = this.agentGeneration;
        if (this.firstSessionPage?.generation === generation) return this.firstSessionPage.request;
        const request = this.requestSessionPage(null).finally(() => {
            if (this.firstSessionPage?.request === request) this.firstSessionPage = null;
        });
        this.firstSessionPage = { generation, request };
        return request;
    }

    private async requestSessionPage(cursor: string) {
        const conn = await this.ensureConnected();
        if (conn.capabilities?.sessionCapabilities?.list == null) {
            globalStore.set(this.sessionListAtom, []);
            return;
        }
        const rsp = await this.call("session/list", cursor ? { cursor } : {});
        if (cursor && globalStore.get(this.sessionListCursorAtom) !== cursor) return;
        if (globalStore.get(this.connAtom).connId !== conn.connId) {
            return;
        }
        const earlier = cursor ? (globalStore.get(this.sessionListAtom) ?? []) : [];
        globalStore.set(this.sessionListAtom, [...earlier, ...(rsp?.sessions ?? [])]);
        globalStore.set(this.sessionListCursorAtom, rsp?.nextCursor ?? null);
    }

    refreshSessionList() {
        return this.run(() => this.fetchSessionPage(null));
    }

    loadMoreSessions() {
        const cursor = globalStore.get(this.sessionListCursorAtom);
        if (cursor == null) {
            return Promise.resolve();
        }
        return this.run(() => this.fetchSessionPage(cursor));
    }

    // Keep the current conversation visible until the requested history has loaded.
    openSession(info: AcpSessionInfo) {
        this.startupSession = null;
        return this.run(() => this.loadSession(info));
    }

    private async loadSession(info: AcpSessionInfo) {
        if (this.historyLoad != null) {
            return Promise.resolve();
        }
        const load = { sessionId: info.sessionId, events: [] as AcpEvent[], timeline: new HistoryTimeline() };
        this.historyLoad = load;
        const epoch = this.sessionEpoch;
        try {
            const conn = await this.ensureConnected();
            if (epoch !== this.sessionEpoch) return;
            const canLoad = !!conn.capabilities?.loadSession;
            if (!canLoad && conn.capabilities?.sessionCapabilities?.resume == null) {
                throw new Error("This agent cannot reopen earlier sessions.");
            }
            const agent = globalStore.get(this.activeAgentAtom);
            const cwd = info.cwd ?? this.getCwd();
            const params = { sessionId: info.sessionId, cwd, mcpServers: agent?.mcpservers ?? [] };
            const rsp = await this.call(canLoad ? "session/load" : "session/resume", params);
            if (epoch !== this.sessionEpoch || globalStore.get(this.connAtom).connId !== conn.connId) {
                return;
            }
            this.historyLoad = null;
            this.resetSession();
            globalStore.set(this.sessionIdAtom, info.sessionId);
            globalStore.set(
                this.sessionAtom,
                { ...seedSessionState(this.sessionMemos.get(info.sessionId), this.lastCommands),
                    items: load.timeline.items, nextItemSeq: load.timeline.nextItemSeq }
            );
            globalStore.set(this.cwdAtom, rsp?.cwd ?? cwd);
            this.adoptSession(info.sessionId, rsp);
            let state = globalStore.get(this.sessionAtom);
            let historyCwd = rsp?.cwd ?? cwd;
            for (const event of load.events) {
                if (event.kind === "session_update") {
                    state = applySessionUpdate(state, event.payload);
                    if (event.payload.sessionUpdate === "session_info_update" && event.payload.cwd) {
                        historyCwd = event.payload.cwd;
                    }
                } else {
                    this.handleEvent(event);
                }
            }
            this.setSessionCwd(historyCwd);
            this.updateSession(() => ({ ...state, title: info.title ?? state.title }));
        } finally {
            if (this.historyLoad === load) {
                this.historyLoad = null;
            }
        }
    }

    retryOpenSession() {
        const sessionId = globalStore.get(this.sessionIdAtom);
        if (sessionId == null) {
            return Promise.resolve();
        }
        return this.openSession({
            sessionId,
            cwd: this.getSessionCwd(),
            title: globalStore.get(this.sessionAtom).title,
        });
    }

    deleteSession(info: AcpSessionInfo) {
        return this.run(async () => {
            const connId = globalStore.get(this.connAtom).connId;
            await this.call("session/delete", { sessionId: info.sessionId });
            if (globalStore.get(this.connAtom).connId !== connId) {
                return;
            }
            this.sessionMemos.delete(info.sessionId);
            const sessions = globalStore.get(this.sessionListAtom) ?? [];
            globalStore.set(
                this.sessionListAtom,
                sessions.filter((s) => s.sessionId !== info.sessionId)
            );
            if (globalStore.get(this.sessionIdAtom) === info.sessionId) {
                this.sessionStorage.write(null);
                this.resetSession();
            }
        });
    }

    authenticate(methodId: string) {
        return this.run(async () => {
            await this.ensureConnected();
            await this.call("authenticate", { methodId });
            globalStore.set(this.authRequiredAtom, false);
        });
    }

    // ---------------------------------------------------------------- prompt turn

    // Takes what is typed. A turn in flight does not turn it away: the prompt waits in the queue
    // and leaves as the turns ahead of it end.
    sendPrompt() {
        if (this.historyLoad != null || globalStore.get(this.sessionAtom).readOnly) {
            return Promise.resolve();
        }
        const text = globalStore.get(this.inputAtom).trim();
        const attachments = globalStore.get(this.attachmentsAtom);
        if (text === "" && attachments.length === 0) {
            return Promise.resolve();
        }
        const blocks: AcpContentBlock[] = [...attachments];
        if (text !== "") {
            blocks.push({ type: "text", text });
        }
        this.recordInputHistory(text);
        // the input clears now: the prompt is accepted whether it leaves at once or after the running turn
        globalStore.set(this.inputAtom, "");
        globalStore.set(this.attachmentsAtom, []);
        globalStore.set(this.queuedPromptsAtom, [...globalStore.get(this.queuedPromptsAtom), blocks]);
        return this.pumpQueue();
    }

    // Takes one prompt back out of the queue. The index is the position the panel showed it at.
    removeQueuedPrompt(index: number) {
        const queue = globalStore.get(this.queuedPromptsAtom);
        if (index < 0 || index >= queue.length) {
            return;
        }
        globalStore.set(
            this.queuedPromptsAtom,
            queue.filter((_, i) => i !== index)
        );
    }

    // Sends queued prompts one at a time, oldest first, each waiting for the turn before it to end.
    // Called on every send and whenever a turn ends, so a pump that stood aside mid-turn is picked up again.
    async pumpQueue(): Promise<void> {
        if (this.pumping || globalStore.get(this.isStreamingAtom)) {
            return;
        }
        this.pumping = true;
        const generation = this.agentGeneration;
        try {
            while (generation === this.agentGeneration && !globalStore.get(this.isStreamingAtom)) {
                const [next, ...rest] = globalStore.get(this.queuedPromptsAtom);
                if (next == null) {
                    return;
                }
                globalStore.set(this.queuedPromptsAtom, rest);
                if (!(await this.submitPrompt(next))) {
                    // the turn never started: keep this prompt at the head and leave the rest behind it
                    if (generation === this.agentGeneration) {
                        globalStore.set(this.queuedPromptsAtom, [next, ...globalStore.get(this.queuedPromptsAtom)]);
                    }
                    return;
                }
            }
        } finally {
            this.pumping = false;
            if (generation !== this.agentGeneration) {
                void this.pumpQueue();
            }
        }
    }

    // Starts one turn. Resolves to whether the prompt actually reached the agent: a turn in flight
    // leaves isStreamingAtom set, and a prompt that never started is safe to queue again.
    private async submitPrompt(blocks: AcpContentBlock[]): Promise<boolean> {
        let started = false;
        const epoch = this.sessionEpoch;
        await this.run(async () => {
            await this.ensureSession();
            if (epoch !== this.sessionEpoch) {
                return;
            }
            const connId = globalStore.get(this.connAtom).connId;
            const sessionId = globalStore.get(this.sessionIdAtom);
            this.updateSession((s) => appendUserMessage(s, blocks));
            globalStore.set(this.isStreamingAtom, true);
            try {
                started = true;
                await RpcApi.AcpPromptCommand(TabRpcClient, {
                    connid: connId,
                    sessionid: sessionId,
                    prompt: blocks,
                });
            } catch (e) {
                if (epoch === this.sessionEpoch) {
                    globalStore.set(this.isStreamingAtom, false);
                }
                started = false;
                throw e;
            }
        });
        return started;
    }

    cancel() {
        const connId = globalStore.get(this.connAtom).connId;
        const sessionId = globalStore.get(this.sessionIdAtom);
        if (connId == null || sessionId == null) {
            return Promise.resolve();
        }
        return this.run(async () => {
            globalStore.set(this.pendingRequestsAtom, []);
            await RpcApi.AcpCancelCommand(TabRpcClient, { connid: connId, sessionid: sessionId });
        });
    }

    respond(requestId: string, result: any) {
        const connId = globalStore.get(this.connAtom).connId;
        globalStore.set(
            this.pendingRequestsAtom,
            globalStore.get(this.pendingRequestsAtom).filter((r) => r.requestId !== requestId)
        );
        return this.run(async () => {
            await RpcApi.AcpRespondCommand(TabRpcClient, { connid: connId, requestid: requestId, result });
        });
    }

    setMode(modeId: string) {
        return this.run(async () => {
            const sessionId = globalStore.get(this.sessionIdAtom);
            const epoch = this.sessionEpoch;
            const rsp = await this.call("session/set_mode", { sessionId, modeId });
            if (epoch === this.sessionEpoch) {
                this.updateSession((s) =>
                    s.modes ? { ...s, modes: rsp?.modes ?? { ...s.modes, currentModeId: modeId } } : s
                );
            }
        });
    }

    async sendConfigOption(configId: string, value: string | boolean) {
        const epoch = this.sessionEpoch;
        const sessionId = globalStore.get(this.sessionIdAtom);
        const params: any = { sessionId, configId, value };
        if (typeof value === "boolean") {
            params.type = "boolean";
        }
        const rsp = await this.call("session/set_config_option", params);
        if (epoch === this.sessionEpoch) {
            this.updateSession((s) => ({ ...s, configOptions: rsp?.configOptions ?? s.configOptions }));
        }
    }

    setConfigOption(configId: string, value: string | boolean) {
        return this.run(() => this.sendConfigOption(configId, value));
    }

    // Applies a model and a thinking level chosen together. The model goes first: which levels
    // exist depends on the model, and the agent only reports them once the model is switched.
    applyModelSelection(modelValue: string, thinkingValue: string) {
        return this.run(async () => {
            const epoch = this.sessionEpoch;
            const before = splitConfigOptions(globalStore.get(this.sessionAtom));
            if (before.modelOption != null && modelValue != null && modelValue !== before.modelOption.currentValue) {
                await this.sendConfigOption(before.modelOption.id, modelValue);
            }
            if (epoch !== this.sessionEpoch) {
                return;
            }
            const thinking = splitConfigOptions(globalStore.get(this.sessionAtom)).thinkingOption;
            if (thinking == null || thinkingValue == null || thinkingValue === thinking.currentValue) {
                return;
            }
            if (optionChoices(thinking).some((choice) => choice.value === thinkingValue)) {
                await this.sendConfigOption(thinking.id, thinkingValue);
            }
        });
    }

    terminalOutput(terminalId: string) {
        const connId = globalStore.get(this.connAtom).connId;
        return RpcApi.AcpTerminalOutputCommand(TabRpcClient, { connid: connId, terminalid: terminalId });
    }
}
