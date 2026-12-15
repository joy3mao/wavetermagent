// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 依赖 AgentModel 的 activeAgentAtom、connAtom、sessionIdAtom、sessionAtom 与 getSessionCwd
 * [OUTPUT]: 导出 AgentInfo 组件与 describeCapabilities
 * [POS]: agentpanel 头部下方的信息面板。只读地展示当前 agent 是谁、如何启动、支持什么、当前会话是哪个；用于排查"为什么某个功能没有出现"
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import { cn } from "@/util/util";
import { useAtomValue } from "jotai";
import { memo, useState } from "react";
import type { AcpAgentCapabilities } from "./acptypes";
import { AgentModel } from "./agent-model";

// The optional ACP features an agent declared, in the words a user would recognise.
export function describeCapabilities(caps: AcpAgentCapabilities): string[] {
    if (caps == null) {
        return [];
    }
    const session = caps.sessionCapabilities ?? {};
    const prompt = caps.promptCapabilities ?? {};
    const mcp = caps.mcpCapabilities ?? {};
    const features: [boolean, string][] = [
        [!!caps.loadSession, "load session"],
        [session.list != null, "list sessions"],
        [session.resume != null, "resume session"],
        [session.close != null, "close session"],
        [session.delete != null, "delete session"],
        [!!prompt.image, "images"],
        [!!prompt.audio, "audio"],
        [!!prompt.embeddedContext, "embedded files"],
        [!!mcp.http, "MCP over HTTP"],
        [!!mcp.sse, "MCP over SSE"],
    ];
    return features.filter(([supported]) => supported).map(([, label]) => label);
}

function InfoRow({
    label,
    value,
    mono,
    copyable,
}: {
    label: string;
    value: string;
    mono?: boolean;
    copyable?: boolean;
}) {
    const [copied, setCopied] = useState(false);
    if (!value) {
        return null;
    }
    const copy = async () => {
        await navigator.clipboard.writeText(value);
        setCopied(true);
        setTimeout(() => setCopied(false), 1200);
    };
    return (
        <div className="flex items-start gap-2 py-0.5">
            <span className="w-[72px] shrink-0 text-muted">{label}</span>
            <span className={cn("flex-1 min-w-0 break-all text-secondary", mono && "font-mono text-[11px]")}>
                {value}
            </span>
            {copyable && (
                <i
                    className={cn(
                        "fa-solid mt-[2px] cursor-pointer text-muted hover:text-primary",
                        copied ? "fa-check" : "fa-copy"
                    )}
                    title="Copy"
                    onClick={copy}
                />
            )}
        </div>
    );
}

export const AgentInfo = memo(() => {
    const model = AgentModel.getInstance();
    const agent = useAtomValue(model.activeAgentAtom);
    const conn = useAtomValue(model.connAtom);
    const sessionId = useAtomValue(model.sessionIdAtom);
    const session = useAtomValue(model.sessionAtom);
    if (agent == null) {
        return <div className="px-3 py-2 text-[12px] text-muted border-b border-gray-600">No agent is configured.</div>;
    }
    const info = conn.agentInfo;
    const reported = [info?.title ?? info?.name, info?.version].filter(Boolean).join(" ");
    const capabilities = describeCapabilities(conn.capabilities);
    const authMethods = (conn.authMethods ?? []).map((method) => method.name).join(", ");
    const currentMode = session.modes?.availableModes?.find((mode) => mode.id === session.modes.currentModeId);
    return (
        <div className="px-3 py-1.5 border-b border-gray-600 bg-zinc-900/60 text-[12px] max-h-64 overflow-y-auto">
            <InfoRow label="Agent" value={`${agent["display:name"] || agent.id} (${agent.id})`} />
            <InfoRow label="Reports as" value={reported} />
            <InfoRow label="Command" value={[agent.cmd, agent["cmd:args"]].filter(Boolean).join(" ")} mono copyable />
            <InfoRow label="Status" value={conn.status} />
            <InfoRow label="Session" value={sessionId} mono copyable />
            <InfoRow label="Directory" value={sessionId ? model.getSessionCwd() : null} mono copyable />
            <InfoRow label="Mode" value={currentMode?.name} />
            <InfoRow label="Supports" value={capabilities.join(", ")} />
            <InfoRow label="Sign-in" value={authMethods} />
            <InfoRow label="Commands" value={session.commands.map((cmd) => "/" + cmd.name).join("  ")} mono />
            {conn.status !== "connected" && (
                <div className="py-0.5 text-muted">Start the agent to see what it reports and supports.</div>
            )}
        </div>
    );
});
AgentInfo.displayName = "AgentInfo";
