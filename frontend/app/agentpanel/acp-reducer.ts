// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 依赖 ./acptypes 的协议类型与 SessionState
 * [OUTPUT]: 导出 HistoryTimeline 增量重建历史，导出 applySessionUpdate（session/update → 新状态）、appendUserMessage、appendNotice、groupTimeline（时间线 → 渲染分组）、copyableReplyIds（每个已完成轮次的末条回复）、shouldShowModes、visibleConfigOptions、splitConfigOptions、optionChoices、optionValueName、usagePercent、formatTokenCount、formatUsage、workspaceCandidates、memoOfSession、seedSessionState
 * [POS]: agentpanel 的纯函数核心。agent-model 用它更新状态，agentmessages 用它分组，选项栏用它以 K 显示上下文用量与上限
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import type {
    AcpAvailableCommand,
    AcpConfigOption,
    AcpConfigOptionValue,
    AcpContentBlock,
    AcpSessionInfo,
    AcpSessionUpdate,
    AcpToolCall,
    AcpUsage,
    MessageItemKind,
    SessionState,
    TimelineItem,
} from "./acptypes";
import { makeEmptySessionState } from "./acptypes";

const ChunkKinds: Record<string, MessageItemKind> = {
    user_message_chunk: "user",
    agent_message_chunk: "assistant",
    agent_thought_chunk: "thought",
};

function nextId(state: SessionState): [string, number] {
    return ["item-" + state.nextItemSeq, state.nextItemSeq + 1];
}

// Consecutive text chunks of one message concatenate; any other block type starts a new block.
function appendBlock(blocks: AcpContentBlock[], block: AcpContentBlock): AcpContentBlock[] {
    const last = blocks[blocks.length - 1];
    if (block.type === "text" && last?.type === "text") {
        return [...blocks.slice(0, -1), { ...last, text: last.text + block.text }];
    }
    return [...blocks, block];
}

function applyChunk(state: SessionState, kind: MessageItemKind, update: AcpSessionUpdate): SessionState {
    const block = update.content as AcpContentBlock;
    if (block == null) {
        return state;
    }
    const messageId: string = update.messageId;
    const last = state.items[state.items.length - 1];
    const continuesLast =
        last != null &&
        last.kind === kind &&
        (messageId == null || last.messageId == null || last.messageId === messageId);
    if (continuesLast) {
        const merged = { ...last, blocks: appendBlock(last.blocks, block) } as TimelineItem;
        return { ...state, items: [...state.items.slice(0, -1), merged] };
    }
    const [id, nextItemSeq] = nextId(state);
    const item = { kind, id, messageId, blocks: [block] } as TimelineItem;
    return { ...state, items: [...state.items, item], nextItemSeq };
}

// ACP sends only changed fields on tool_call_update, and omitted or null fields mean "unchanged".
function mergeToolCall(prev: AcpToolCall, patch: AcpToolCall): AcpToolCall {
    const merged: AcpToolCall = { ...prev };
    for (const [key, value] of Object.entries(patch)) {
        if (value != null) {
            merged[key] = value;
        }
    }
    return merged;
}

function extractToolCall(update: AcpSessionUpdate): AcpToolCall {
    const { sessionUpdate: _su, ...toolCall } = update;
    return toolCall as AcpToolCall;
}

function applyToolCall(state: SessionState, update: AcpSessionUpdate): SessionState {
    const patch = extractToolCall(update);
    const idx = state.items.findIndex((item) => item.kind === "tool" && item.toolCall.toolCallId === patch.toolCallId);
    if (idx !== -1) {
        const existing = state.items[idx] as Extract<TimelineItem, { kind: "tool" }>;
        const items = [...state.items];
        items[idx] = { ...existing, toolCall: mergeToolCall(existing.toolCall, patch) };
        return { ...state, items };
    }
    const [id, nextItemSeq] = nextId(state);
    const toolCall: AcpToolCall = { status: "pending", kind: "other", ...patch };
    return { ...state, items: [...state.items, { kind: "tool", id, toolCall }], nextItemSeq };
}

function applyPlanUpdate(state: SessionState, update: AcpSessionUpdate): SessionState {
    const plan = update.plan;
    if (plan?.type === "markdown") {
        return { ...state, plan: [], planMarkdown: plan.content ?? "" };
    }
    return { ...state, plan: plan?.entries ?? [], planMarkdown: null };
}

export function appendNotice(
    state: SessionState,
    severity: "info" | "warning" | "error",
    title: string,
    description?: string
): SessionState {
    const [id, nextItemSeq] = nextId(state);
    return { ...state, items: [...state.items, { kind: "notice", id, severity, title, description }], nextItemSeq };
}

export function appendUserMessage(state: SessionState, blocks: AcpContentBlock[]): SessionState {
    const [id, nextItemSeq] = nextId(state);
    return { ...state, items: [...state.items, { kind: "user", id, blocks }], nextItemSeq };
}

export function applySessionUpdate(state: SessionState, update: AcpSessionUpdate): SessionState {
    const chunkKind = ChunkKinds[update.sessionUpdate];
    if (chunkKind != null) {
        return applyChunk(state, chunkKind, update);
    }
    switch (update.sessionUpdate) {
        case "tool_call":
        case "tool_call_update":
            return applyToolCall(state, update);
        case "plan":
            return { ...state, plan: update.entries ?? [], planMarkdown: null };
        case "plan_update":
            return applyPlanUpdate(state, update);
        case "plan_removed":
            return { ...state, plan: [], planMarkdown: null };
        case "available_commands_update":
            return { ...state, commands: update.availableCommands ?? [] };
        case "current_mode_update":
            if (state.modes == null) {
                return state;
            }
            return { ...state, modes: { ...state.modes, currentModeId: update.currentModeId } };
        case "config_option_update":
            return { ...state, configOptions: update.configOptions ?? [] };
        case "session_info_update":
            return { ...state, title: update.title ?? state.title };
        case "usage_update":
            return { ...state, usage: { used: update.used, size: update.size, cost: update.cost } };
        case "notice":
            return appendNotice(state, update.severity ?? "info", update.title ?? "", update.description);
        case "compaction_update":
            if (update.status !== "completed" && update.status !== "failed") {
                return state;
            }
            return appendNotice(
                state,
                update.status === "failed" ? "error" : "info",
                "Context compaction " + update.status,
                update.summary ?? update.error
            );
    }
    return state;
}

// 历史重放独占此数组。普通文本只需合并末项，工具补丁按工具 ID 定位。
export class HistoryTimeline {
    readonly items: TimelineItem[] = [];
    private seed = makeEmptySessionState();
    nextItemSeq = this.seed.nextItemSeq;
    private toolIndexes = new Map<string, number>();

    append(update: AcpSessionUpdate): boolean {
        const kind = update.sessionUpdate;
        const tool = kind === "tool_call" || kind === "tool_call_update";
        if (!tool && !ChunkKinds[kind] && kind !== "notice" && kind !== "compaction_update") return false;
        const index = tool ? this.toolIndexes.get(update.toolCallId) : this.items.length - 1;
        const previous = this.items[index];
        const state = applySessionUpdate({
            ...this.seed, nextItemSeq: this.nextItemSeq, items: previous ? [previous] : [],
        }, update);
        if (previous) this.items[index] = state.items[0];
        if (state.nextItemSeq !== this.nextItemSeq) {
            if (tool) this.toolIndexes.set(update.toolCallId, this.items.length);
            this.items.push(state.items[state.items.length - 1]);
            this.nextItemSeq = state.nextItemSeq;
        }
        return true;
    }
}

// An agent may offer both session modes and config options. Only a config option of category
// "mode" replaces the mode list; options for the model, thinking level and so on sit beside it.
export function shouldShowModes(state: SessionState): boolean {
    if (state.modes == null || !(state.modes.availableModes?.length > 0)) {
        return false;
    }
    return !state.configOptions.some((option) => option.category === "mode");
}

export function visibleConfigOptions(state: SessionState): AcpConfigOption[] {
    return state.configOptions.filter((option) => option.category !== "context");
}

// The model and the thinking level are chosen together in one control; every other visible option stands alone.
export function splitConfigOptions(state: SessionState): {
    modelOption: AcpConfigOption;
    thinkingOption: AcpConfigOption;
    others: AcpConfigOption[];
} {
    const visible = visibleConfigOptions(state);
    const selects = visible.filter((option) => option.type === "select");
    const modelOption = selects.find((option) => option.category === "model");
    const thinkingOption = selects.find((option) => option.category === "thought_level");
    const others = visible.filter((option) => option !== modelOption && option !== thinkingOption);
    return { modelOption, thinkingOption, others };
}

// Every choice of a select option, with groups flattened.
export function optionChoices(option: AcpConfigOption): AcpConfigOptionValue[] {
    return (option?.options ?? []).flatMap((choice) => ("group" in choice ? choice.options : [choice]));
}

// The display name of an option's current value; the raw value when the agent lists no match.
export function optionValueName(option: AcpConfigOption): string {
    const match = optionChoices(option).find((choice) => choice.value === option.currentValue);
    return match ? match.name : String(option.currentValue);
}

// The share of the context window in use, 0 to 100; null when the agent reports no window size.
export function usagePercent(usage: AcpUsage): number {
    if (usage == null || !(usage.size > 0)) {
        return null;
    }
    return Math.min(100, Math.max(0, Math.round((usage.used / usage.size) * 100)));
}

const TokensPerK = 1_000;

export function formatTokenCount(tokens: number): string {
    const thousands = (tokens || 0) / TokensPerK;
    const decimals = thousands >= 100 ? 0 : thousands >= 10 ? 1 : thousands >= 1 ? 2 : 3;
    const fixed = thousands.toFixed(decimals);
    return `${fixed.includes(".") ? fixed.replace(/0+$/, "").replace(/\.$/, "") : fixed}K`;
}

export function formatUsage(usage: AcpUsage): string {
    if (usage == null || !(usage.size > 0)) {
        return null;
    }
    const pct = Math.round((usage.used / usage.size) * 100);
    return `${formatTokenCount(usage.used)} / ${formatTokenCount(usage.size)} (${pct}%)`;
}

// What the panel remembers about a session after leaving it: the parts an agent announces
// once and is not obliged to announce again when the session is reopened.
export type SessionMemo = Pick<SessionState, "commands" | "usage" | "modes" | "configOptions">;

export function memoOfSession(state: SessionState): SessionMemo {
    return { commands: state.commands, usage: state.usage, modes: state.modes, configOptions: state.configOptions };
}

// The starting state of a session being reopened. It begins from what the panel remembers of that
// session; with nothing remembered, the agent's last known command list still applies, since
// commands belong to the agent more than to one session. Updates from the agent replace all of it.
export function seedSessionState(memo: SessionMemo, fallbackCommands: AcpAvailableCommand[]): SessionState {
    const empty = makeEmptySessionState();
    if (memo == null) {
        return { ...empty, commands: fallbackCommands ?? [] };
    }
    const commands = memo.commands?.length > 0 ? memo.commands : (fallbackCommands ?? []);
    return { ...empty, ...memo, commands };
}

export type WorkspaceCandidate = { path: string; source: "current" | "terminal" | "recent" };

// The directories offered when starting a session, most relevant first and without repeats:
// the current workspace, the focused terminal's directory, then directories of earlier sessions.
export function workspaceCandidates(
    current: string,
    terminalDir: string,
    sessions: AcpSessionInfo[]
): WorkspaceCandidate[] {
    const seen = new Set<string>();
    const out: WorkspaceCandidate[] = [];
    const add = (path: string, source: WorkspaceCandidate["source"]) => {
        if (path && !seen.has(path)) {
            seen.add(path);
            out.push({ path, source });
        }
    };
    add(current, "current");
    add(terminalDir, "terminal");
    for (const session of sessions ?? []) {
        add(session.cwd, "recent");
    }
    return out;
}

export type TimelineGroup =
    | { kind: "item"; item: TimelineItem }
    | { kind: "work"; id: string; items: TimelineItem[]; toolCount: number; thoughtCount: number };

export function copyableReplyIds(items: TimelineItem[], isStreaming: boolean): Set<string> {
    const ids = new Set<string>();
    let needsReply = !isStreaming;
    for (let index = items.length - 1; index >= 0; index--) {
        const item = items[index];
        if (item.kind === "user") {
            needsReply = true;
        } else if (item.kind === "assistant" && needsReply) {
            ids.add(item.id);
            needsReply = false;
        }
    }
    return ids;
}

// Folds each run of thoughts and tool calls into one "work" group, so the agent's
// tool loop between two visible messages collapses as a unit.
export function groupTimeline(items: TimelineItem[]): TimelineGroup[] {
    const groups: TimelineGroup[] = [];
    for (const item of items) {
        if (item.kind !== "tool" && item.kind !== "thought") {
            groups.push({ kind: "item", item });
            continue;
        }
        const last = groups[groups.length - 1];
        if (last?.kind === "work") {
            last.items.push(item);
            last.toolCount += item.kind === "tool" ? 1 : 0;
            last.thoughtCount += item.kind === "thought" ? 1 : 0;
            continue;
        }
        groups.push({
            kind: "work",
            id: "work-" + item.id,
            items: [item],
            toolCount: item.kind === "tool" ? 1 : 0,
            thoughtCount: item.kind === "thought" ? 1 : 0,
        });
    }
    return groups;
}
