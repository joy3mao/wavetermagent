// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 无运行时依赖；字段名与 ACP v1 协议（agentclientprotocol.com）逐字一致
 * [OUTPUT]: 导出 ACP 协议类型、面板状态类型与账户额度类型。
 * [POS]: agentpanel 的类型地基。reducer、model、全部渲染组件依赖它，它不依赖任何同级文件
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

export type AcpAnnotations = Record<string, any>;

export type AcpTextContent = { type: "text"; text: string; annotations?: AcpAnnotations };
export type AcpImageContent = { type: "image"; data: string; mimeType: string; uri?: string };
export type AcpAudioContent = { type: "audio"; data: string; mimeType: string };
export type AcpResourceLink = {
    type: "resource_link";
    uri: string;
    name: string;
    mimeType?: string;
    title?: string;
    description?: string;
    size?: number;
};
export type AcpEmbeddedResource = {
    type: "resource";
    resource: { uri: string; mimeType?: string; text?: string; blob?: string };
};
export type AcpContentBlock =
    | AcpTextContent
    | AcpImageContent
    | AcpAudioContent
    | AcpResourceLink
    | AcpEmbeddedResource;

export type AcpToolKind =
    | "read"
    | "edit"
    | "delete"
    | "move"
    | "search"
    | "execute"
    | "think"
    | "fetch"
    | "switch_mode"
    | "other";
export type AcpToolStatus = "pending" | "in_progress" | "completed" | "failed";

export type AcpToolCallLocation = { path: string; line?: number };
export type AcpToolCallContent =
    | { type: "content"; content: AcpContentBlock }
    | { type: "diff"; path: string; oldText?: string; newText: string }
    | { type: "terminal"; terminalId: string }
    | { type: "session"; sessionId: string };

export type AcpToolCall = {
    toolCallId: string;
    title?: string;
    name?: string;
    kind?: AcpToolKind;
    status?: AcpToolStatus;
    content?: AcpToolCallContent[];
    locations?: AcpToolCallLocation[];
    rawInput?: any;
    rawOutput?: any;
};

export type AcpPlanEntry = {
    content: string;
    priority: "high" | "medium" | "low";
    status: "pending" | "in_progress" | "completed";
};

export type AcpAvailableCommand = { name: string; description?: string; input?: { hint?: string } };

export type AcpSessionMode = { id: string; name: string; description?: string };
export type AcpSessionModeState = { currentModeId: string; availableModes: AcpSessionMode[] };

export type AcpConfigOptionValue = { value: string; name: string; description?: string };
export type AcpConfigOptionGroup = { group: string; name: string; options: AcpConfigOptionValue[] };
export type AcpConfigOption = {
    id: string;
    name: string;
    description?: string;
    category?: string;
    type: "select" | "boolean";
    currentValue: string | boolean;
    options?: (AcpConfigOptionValue | AcpConfigOptionGroup)[];
};

export type AcpPermissionOption = {
    optionId: string;
    name: string;
    kind: "allow_once" | "allow_always" | "reject_once" | "reject_always";
};

export type AcpUsage = { used: number; size: number; cost?: { amount: number; currency: string } };
export type AgentRateWindow = { usedPercent: number; windowDurationMins?: number; resetsAt?: number; label?: string };
export type AgentRateLimits = {
    primary?: AgentRateWindow;
    secondary?: AgentRateWindow;
    additional?: AgentRateWindow[];
    credits?: { balance: string | null; hasCredits: boolean; unlimited: boolean };
};

export type AcpSessionInfo = { sessionId: string; cwd?: string; title?: string; updatedAt?: string };

export type AcpAuthMethod = { id: string; name: string; description?: string };

export type AcpAgentCapabilities = {
    loadSession?: boolean;
    promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
    mcpCapabilities?: { http?: boolean; sse?: boolean };
    auth?: { logout?: any };
    sessionCapabilities?: { list?: any; resume?: any; close?: any; delete?: any };
};

export type AcpSessionUpdate = { sessionUpdate: string; [key: string]: any };

// A request the agent sent to the client that only the user can answer.
export type AcpPendingRequest = {
    requestId: string;
    method: "session/request_permission" | "elicitation/create";
    params: any;
};

export type TimelineItem =
    | { kind: "user"; id: string; messageId?: string; blocks: AcpContentBlock[] }
    | { kind: "assistant"; id: string; messageId?: string; blocks: AcpContentBlock[] }
    | { kind: "thought"; id: string; messageId?: string; blocks: AcpContentBlock[] }
    | { kind: "tool"; id: string; toolCall: AcpToolCall }
    | { kind: "notice"; id: string; severity: "info" | "warning" | "error"; title: string; description?: string };

export type MessageItemKind = "user" | "assistant" | "thought";

export type SessionState = {
    readOnly: boolean;
    items: TimelineItem[];
    plan: AcpPlanEntry[];
    planMarkdown: string;
    commands: AcpAvailableCommand[];
    modes: AcpSessionModeState;
    configOptions: AcpConfigOption[];
    usage: AcpUsage;
    title: string;
    nextItemSeq: number;
};

export function makeEmptySessionState(): SessionState {
    return {
        readOnly: false,
        items: [],
        plan: [],
        planMarkdown: null,
        commands: [],
        modes: null,
        configOptions: [],
        usage: null,
        title: null,
        nextItemSeq: 1,
    };
}
