// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 接收 Wave 标签页 ID 和已确认的会话目录。
 * [OUTPUT]: 按标签页读写 Agent、会话 ID 和目录。
 * [POS]: 为 AgentModel 保存重开入口。历史正文由驱动加载。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

export type SavedSession = { agentId: string; sessionId: string; cwd: string };

export class AgentSessionStorage {
    private readonly key: string;

    constructor(tabId: string) {
        this.key = tabId ? "wave.agent.session." + tabId : null;
    }

    read(): SavedSession | null {
        if (!this.key) return null;
        try {
            const saved = JSON.parse(localStorage.getItem(this.key));
            if (
                [saved?.agentId, saved?.sessionId, saved?.cwd].every(
                    (value) => typeof value === "string" && value.trim()
                )
            ) {
                return saved;
            }
        } catch {
            // 存储不可用或内容损坏时，仍可新建会话。
        }
        return null;
    }

    write(session: SavedSession | null) {
        if (!this.key) return;
        try {
            if (session) localStorage.setItem(this.key, JSON.stringify(session));
            else localStorage.removeItem(this.key);
        } catch {
            // 本地存储失败不影响正在运行的会话。
        }
    }
}
