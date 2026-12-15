// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 依赖 @/app/asset/claude-color.svg（Claude 的彩色标志）与 makeIconClass（Font Awesome 图标类）
 * [OUTPUT]: 导出 AgentIcon 组件与 isClaudeAgent
 * [POS]: agentpanel 中 agent 图标的唯一渲染点。Claude Code 用 Claude 的标志形状，其余 agent 用配置的 display:icon；各处使用 AgentModel 分配的颜色
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import ClaudeColorSvg from "@/app/asset/claude-color.svg";
import { cn, makeIconClass } from "@/util/util";
import type { AgentEntry } from "./agent-model";

const ClaudeIconName = "claude";
const DefaultIconName = "robot";

// Claude Code by its native driver, or any agent whose config asks for the Claude mark.
export function isClaudeAgent(agent: AgentEntry): boolean {
    return agent != null && (agent.type === "claude" || agent["display:icon"] === ClaudeIconName);
}

type AgentIconProps = { agent: AgentEntry; sizePx: number; className?: string };

export function AgentIcon({ agent, sizePx, className }: AgentIconProps) {
    if (isClaudeAgent(agent)) {
        return (
            <span
                className={cn(
                    "inline-flex shrink-0 [&_svg]:w-full [&_svg]:h-full",
                    agent.iconColor && "[&_svg_path]:fill-current",
                    className
                )}
                style={{ width: sizePx, height: sizePx, color: agent.iconColor }}
                aria-hidden="true"
            >
                <ClaudeColorSvg />
            </span>
        );
    }
    return (
        <i
            className={cn(
                makeIconClass(agent?.["display:icon"], false, {
                    defaultIcon: agent?.type === "codex" ? "sparkles" : DefaultIconName,
                }),
                "text-accent shrink-0",
                className
            )}
            style={{ fontSize: sizePx, color: agent?.iconColor }}
            aria-hidden="true"
        />
    );
}
