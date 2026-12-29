// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 依赖 AgentModel、jotaiStore 的 globalStore，以及被 mock 掉的 RpcApi/global/wps 等环境模块
 * [OUTPUT]: 无导出，只提供用例
 * [POS]: agent-model 的行为测试。覆盖标签页恢复和失败回退。覆盖"loop 进行中发出的消息进入等待队列，回合结束后按旧到新逐条提交"与清屏（只清时间线）
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

import { atoms } from "@/app/store/global";
import { globalStore } from "@/app/store/jotaiStore";
import { RpcApi } from "@/app/store/wshclientapi";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AcpContentBlock } from "./acptypes";
import { AgentModel } from "./agent-model";

const hoisted = vi.hoisted(() => ({ fullConfigAtom: undefined as any }));

vi.mock("@/app/store/global", async () => {
    const jotai = await import("jotai");
    hoisted.fullConfigAtom = jotai.atom({ agents: { test: { type: "acp", display: { name: "Test" } } } });
    return {
        atoms: { fullConfigAtom: hoisted.fullConfigAtom, staticTabId: jotai.atom("tab-1") },
        getApi: () => ({ getHomeDir: () => "/home/user", getPathForFile: () => null }),
        getFocusedBlockId: () => null,
        getSettingsKeyAtom: () => jotai.atom(null),
        createBlock: () => null,
    };
});
vi.mock("@/app/store/wps", () => ({ waveEventSubscribeSingle: () => () => {} }));
vi.mock("@/app/store/wshclientapi", () => ({
    RpcApi: {
        AcpConnectCommand: vi.fn(async () => ({ connid: "conn-1" })),
        AcpCallCommand: vi.fn(async (_client: unknown, data: any) =>
            data.method === "session/new" ? { sessionId: "sess-1" } : {}
        ),
        AcpPromptCommand: vi.fn(async () => {}),
        AcpCancelCommand: vi.fn(async () => {}),
        AcpDisconnectCommand: vi.fn(async () => {}),
        AcpAgentStatusCommand: vi.fn(async () => ({})),
    },
}));
vi.mock("@/app/store/wshrpcutil", () => ({ TabRpcClient: {} }));
vi.mock("@/app/store/wos", () => ({}));
vi.mock("@/app/store/focusManager", () => ({ FocusManager: { getInstance: () => ({ focusType: null }) } }));
vi.mock("@/builder/store/builder-focusmanager", () => ({
    BuilderFocusManager: { getInstance: () => ({ focusType: null }) },
}));
vi.mock("@/app/workspace/workspace-layout-model", async () => {
    const jotai = await import("jotai");
    return { WorkspaceLayoutModel: { getInstance: () => ({ panelVisibleAtom: jotai.atom(false) }) } };
});
vi.mock("./agent-fileopen", () => ({
    resolveLocalPath: (p: string) => p,
    statLocalPath: async () => ({ isdir: true, notfound: false }),
}));

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function promptText(data: any): string {
    return (data.prompt as AcpContentBlock[])
        .filter((block) => block.type === "text")
        .map((block) => (block as { text: string }).text)
        .join("");
}

function promptDone(stopReason = "end_turn"): AcpEvent {
    return { kind: "prompt_done", sessionid: "sess-1", payload: stopReason } as unknown as AcpEvent;
}

function userTexts(model: AgentModel): string[] {
    return globalStore
        .get(model.sessionAtom)
        .items.filter((item) => item.kind === "user")
        .map((item) => (item as any).blocks.map((block: AcpContentBlock) => (block as any).text ?? "").join(""));
}

async function type(model: AgentModel, text: string) {
    globalStore.set(model.inputAtom, text);
    await model.sendPrompt();
    await flush();
}

describe("prompts typed while the agent works", () => {
    let model: AgentModel;
    let promptCalls: ReturnType<typeof vi.fn>;

    beforeEach(() => {
        AgentModel.resetInstance();
        model = AgentModel.getInstance();
        promptCalls = vi.mocked(RpcApi.AcpPromptCommand) as unknown as ReturnType<typeof vi.fn>;
        promptCalls.mockClear();
    });

    it("updates the workspace from the confirmed /cd reply and keeps it after a failed change", async () => {
        const reply = (text: string) => model.handleEvent({
            kind: "session_update", connid: "conn-1", sessionid: "sess-1",
            payload: {sessionUpdate: "agent_message_chunk", content: { type: "text", text }},
        });
        await type(model, "/cd ~/project");
        reply("## /cd\n\n当前工作区：");
        reply("/home/user/project");
        model.handleEvent(promptDone());
        expect(globalStore.get(model.sessionCwdAtom)).toBe("/home/user/project");
        await type(model, "/cd missing");
        reply("## /cd\n\n[ERROR]目录不存在或不是目录: missing");
        model.handleEvent(promptDone());
        expect(model.getSessionCwd()).toBe("/home/user/project");
    });

    it("sends at once when no turn is running", async () => {
        await type(model, "first");
        expect(promptCalls).toHaveBeenCalledTimes(1);
        expect(promptText(promptCalls.mock.calls[0][1] as any)).toBe("first");
        expect(globalStore.get(model.isStreamingAtom)).toBe(true);
        expect(globalStore.get(model.queuedPromptsAtom)).toHaveLength(0);
    });

    it("queues while a turn runs and keeps the input clear", async () => {
        await type(model, "first");
        await type(model, "second");
        await type(model, "third");
        expect(promptCalls).toHaveBeenCalledTimes(1);
        expect(globalStore.get(model.queuedPromptsAtom)).toHaveLength(2);
        expect(globalStore.get(model.inputAtom)).toBe("");
        // a queued prompt is not part of the timeline until it is actually sent
        expect(userTexts(model)).toEqual(["first"]);
    });

    it("sends one queued prompt per finished turn, oldest first", async () => {
        await type(model, "first");
        await type(model, "second");
        await type(model, "third");

        model.handleEvent(promptDone());
        await flush();
        expect(promptCalls).toHaveBeenCalledTimes(2);
        expect(promptText(promptCalls.mock.calls[1][1] as any)).toBe("second");
        expect(userTexts(model)).toEqual(["first", "second"]);
        // one prompt per turn: the third one waits for the second turn to end
        expect(globalStore.get(model.queuedPromptsAtom)).toHaveLength(1);

        model.handleEvent(promptDone());
        await flush();
        expect(promptCalls).toHaveBeenCalledTimes(3);
        expect(promptText(promptCalls.mock.calls[2][1] as any)).toBe("third");
        expect(globalStore.get(model.queuedPromptsAtom)).toHaveLength(0);

        model.handleEvent(promptDone());
        await flush();
        expect(promptCalls).toHaveBeenCalledTimes(3);
    });

    it("clears the screen without touching the session or the queue", async () => {
        await type(model, "first");
        await type(model, "second");
        model.clearTimeline();
        expect(globalStore.get(model.sessionAtom).items).toHaveLength(0);
        expect(globalStore.get(model.errorAtom)).toBeNull();
        expect(globalStore.get(model.queuedPromptsAtom)).toHaveLength(1);
        expect(globalStore.get(model.sessionIdAtom)).toBe("sess-1");
        // the queued prompt still goes out as the running turn ends
        model.handleEvent(promptDone());
        await flush();
        expect(promptCalls).toHaveBeenCalledTimes(2);
        expect(userTexts(model)).toEqual(["second"]);
    });

    it("takes a queued prompt back out and keeps the rest in order", async () => {
        await type(model, "first");
        await type(model, "second");
        await type(model, "third");
        model.removeQueuedPrompt(0);
        expect(globalStore.get(model.queuedPromptsAtom)).toHaveLength(1);
        model.handleEvent(promptDone());
        await flush();
        expect(promptCalls).toHaveBeenCalledTimes(2);
        expect(promptText(promptCalls.mock.calls[1][1] as any)).toBe("third");
        // an index that no longer exists is ignored
        model.removeQueuedPrompt(5);
        expect(globalStore.get(model.queuedPromptsAtom)).toHaveLength(0);
    });

    it("walks what was sent with the arrow keys and gives the draft back", async () => {
        await type(model, "one");
        await type(model, "two");
        globalStore.set(model.inputAtom, "dra");
        expect(model.historyPrev()).toBe(true);
        expect(model.isBrowsingHistory()).toBe(true);
        expect(globalStore.get(model.inputAtom)).toBe("two");
        expect(model.historyPrev()).toBe(true);
        expect(globalStore.get(model.inputAtom)).toBe("one");
        // already at the oldest: the arrow key is left to the caret
        expect(model.historyPrev()).toBe(false);
        expect(globalStore.get(model.inputAtom)).toBe("one");
        expect(model.historyNext()).toBe(true);
        expect(globalStore.get(model.inputAtom)).toBe("two");
        expect(model.historyNext()).toBe(true);
        expect(globalStore.get(model.inputAtom)).toBe("dra");
        expect(model.isBrowsingHistory()).toBe(false);
        expect(model.historyNext()).toBe(false);
    });

    it("forgets the history when the agent is closed", async () => {
        await type(model, "one");
        expect(model.historyPrev()).toBe(true);
        await model.disconnect();
        expect(model.inputHistory).toHaveLength(0);
        expect(model.historyPrev()).toBe(false);
    });

    it("drops the queue when the session is left", async () => {
        await type(model, "first");
        await type(model, "second");
        model.resetSession();
        expect(globalStore.get(model.queuedPromptsAtom)).toHaveLength(0);
    });

    it("keeps a queued prompt when its turn cannot start", async () => {
        await type(model, "first");
        await type(model, "second");
        promptCalls.mockRejectedValueOnce(new Error("connection lost"));
        model.handleEvent(promptDone());
        await flush();
        expect(userTexts(model)).toEqual(["first", "second"]);
        expect(globalStore.get(model.queuedPromptsAtom)).toHaveLength(1);
        expect(globalStore.get(model.errorAtom)).toBe("connection lost");
        // the next finished turn picks the same prompt up again
        promptCalls.mockResolvedValue(undefined);
        model.handleEvent(promptDone());
        await flush();
        expect(globalStore.get(model.queuedPromptsAtom)).toHaveLength(0);
        expect(userTexts(model)).toEqual(["first", "second", "second"]);
    });
});

describe("Codex account limits", () => {
    it("accepts account updates without a session and keeps them when the session changes", () => {
        AgentModel.resetInstance();
        const model = AgentModel.getInstance();
        const rateLimits = { primary: { usedPercent: 25, windowDurationMins: 300 } };
        model.handleEvent({ kind: "session_update", payload: { sessionUpdate: "rate_limits_update", rateLimits } } as AcpEvent);
        model.adoptSession("thread-1", {});
        model.adoptSession("thread-2", {});
        expect(globalStore.get(model.rateLimitsAtom)).toEqual(rateLimits);
        model.handleEvent({ kind: "closed" } as AcpEvent);
        expect(globalStore.get(model.rateLimitsAtom)).toBeNull();
    });
});

describe("opening session history", () => {
    let model: AgentModel;

    beforeEach(() => {
        AgentModel.resetInstance();
        model = AgentModel.getInstance();
        globalStore.set(model.connAtom, {
            status: "connected",
            connId: "conn-1",
            capabilities: { loadSession: true },
        });
        globalStore.set(model.sessionIdAtom, "current");
        vi.mocked(RpcApi.AcpPromptCommand).mockClear();
    });

    it("preserves the visible conversation when the requested history fails to load", async () => {
        vi.mocked(RpcApi.AcpCallCommand).mockRejectedValueOnce(new Error("history unavailable"));
        await model.openSession({ sessionId: "earlier", cwd: "/earlier" });
        expect(globalStore.get(model.sessionIdAtom)).toBe("current");
        expect(globalStore.get(model.errorAtom)).toBe("history unavailable");
    });

    it("publishes the complete timeline without notifying the UI for each replayed event", async () => {
        const sizes: number[] = [];
        const unsubscribe = globalStore.sub(model.sessionAtom, () => sizes.push(globalStore.get(model.sessionAtom).items.length));
        vi.mocked(RpcApi.AcpCallCommand).mockImplementationOnce(async () => {
            for (let i = 0; i < 20000; i++) {
                model.handleEvent({ kind: "session_update", sessionid: "earlier", payload: {
                    sessionUpdate: i % 2 ? "agent_message_chunk" : "user_message_chunk",
                    content: { type: "text", text: String(i) },
                } } as AcpEvent);
            }
            return {};
        });
        await model.openSession({ sessionId: "earlier", cwd: "/earlier" });
        unsubscribe();
        expect(sizes).toContain(20000);
        expect(sizes.every(size => size === 0 || size === 20000)).toBe(true);
        expect(sizes.length).toBeLessThan(10);
    });

    it("shows buffered read-only history and can retry after its writer releases the thread", async () => {
        vi.mocked(RpcApi.AcpCallCommand).mockImplementationOnce(async () => {
            model.handleEvent({
                kind: "session_update",
                sessionid: "earlier",
                payload: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "saved message" } },
            } as AcpEvent);
            return { readOnly: true, cwd: "/actual" };
        });
        await model.openSession({ sessionId: "earlier", cwd: "/earlier" });
        expect(globalStore.get(model.sessionAtom).readOnly).toBe(true);
        expect(userTexts(model)).toEqual(["saved message"]);
        expect(model.getSessionCwd()).toBe("/actual");
        await type(model, "draft");
        expect(RpcApi.AcpPromptCommand).not.toHaveBeenCalled();
        expect(globalStore.get(model.inputAtom)).toBe("draft");

        vi.mocked(RpcApi.AcpCallCommand).mockResolvedValueOnce({ readOnly: false });
        await model.retryOpenSession();
        expect(globalStore.get(model.sessionAtom).readOnly).toBe(false);
        expect(globalStore.get(model.inputAtom)).toBe("draft");
    });
});

describe("deleting session history", () => {
    it("removes a session after the agent confirms deletion and retains it on error", async () => {
        AgentModel.resetInstance();
        const model = AgentModel.getInstance();
        const current = { sessionId: "current" };
        const earlier = { sessionId: "earlier" };
        globalStore.set(model.connAtom, { status: "connected", connId: "conn-1" });
        globalStore.set(model.sessionIdAtom, current.sessionId);
        globalStore.set(model.sessionListAtom, [current, earlier]);

        vi.mocked(RpcApi.AcpCallCommand).mockRejectedValueOnce(new Error("thread busy"));
        await model.deleteSession(earlier);
        expect(globalStore.get(model.sessionListAtom)).toEqual([current, earlier]);
        expect(globalStore.get(model.errorAtom)).toBe("thread busy");

        await model.deleteSession(earlier);
        expect(globalStore.get(model.sessionListAtom)).toEqual([current]);
        expect(globalStore.get(model.sessionIdAtom)).toBe(current.sessionId);

        await model.deleteSession(current);
        expect(globalStore.get(model.sessionListAtom)).toEqual([]);
        expect(globalStore.get(model.sessionIdAtom)).toBeNull();
    });
});

describe("agent icon colors", () => {
    it("uses a configured color and falls back to auto in stable ID order", () => {
        const originalConfig = globalStore.get(hoisted.fullConfigAtom);
        globalStore.set(hoisted.fullConfigAtom, {
            agents: {
                a: { "display:name": "A", "display:iconcolor": "purple", "display:order": 2 },
                b: { "display:name": "B", "display:order": 1 },
            },
        });
        try {
            AgentModel.resetInstance();
            const model = AgentModel.getInstance();
            expect(globalStore.get(model.agentsAtom).map(({ id, iconColor }) => ({ id, iconColor }))).toEqual([
                { id: "b", iconColor: "#34d399" },
                { id: "a", iconColor: "#c084fc" },
            ]);
        } finally {
            globalStore.set(hoisted.fullConfigAtom, originalConfig);
            AgentModel.resetInstance();
        }
    });
});

describe("agent selection after settings change", () => {
    it("waits for the old process to exit before starting the selected agent", async () => {
        const originalConfig = globalStore.get(hoisted.fullConfigAtom);
        try {
            globalStore.set(hoisted.fullConfigAtom, { agents: { a: {}, b: {} } });
            AgentModel.resetInstance();
            const model = AgentModel.getInstance();
            await model.ensureSession();
            const connect = vi.mocked(RpcApi.AcpConnectCommand);
            connect.mockClear();
            let stopped: () => void;
            vi.mocked(RpcApi.AcpDisconnectCommand).mockImplementationOnce(() => new Promise<void>(resolve => {
                stopped = resolve;
            }));
            const switched = model.selectAgent("b");
            await flush();
            expect(stopped).toBeTypeOf("function");
            expect(connect).not.toHaveBeenCalled();
            stopped();
            await switched;
            expect(connect).toHaveBeenCalledTimes(1);
            expect(globalStore.get(model.connAtom).agentId).toBe("b");
        } finally {
            AgentModel.resetInstance();
            globalStore.set(hoisted.fullConfigAtom, originalConfig);
        }
    });

    it("keeps the connected agent when another is enabled, then clears state when the current agent is disabled", async () => {
        const originalConfig = globalStore.get(hoisted.fullConfigAtom);
        const originalAgent = { "display:name": "Original" };
        const earlierAgent = { "display:name": "Earlier" };
        try {
            globalStore.set(hoisted.fullConfigAtom, {
                agents: { a: { ...earlierAgent, enabled: false }, b: originalAgent },
            });
            AgentModel.resetInstance();
            const model = AgentModel.getInstance();
            vi.mocked(RpcApi.AcpConnectCommand).mockResolvedValueOnce({
                connid: "conn-b",
                agentcapabilities: { sessionCapabilities: { list: {} } },
            });
            await model.ensureSession();
            const listRpc = vi.mocked(RpcApi.AcpCallCommand);
            let reply: (value: any) => void;
            listRpc.mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        reply = resolve;
                    })
            );
            const oldHistory = model.fetchSessionPage(null);
            expect(model.fetchSessionPage(null)).toBe(oldHistory);
            await flush();
            globalStore.set(model.sessionListAtom, [{ sessionId: "from-b" }]);
            model.updateSession((session) => ({ ...session, usage: { used: 10, size: 100 } }));
            globalStore.set(hoisted.fullConfigAtom, { agents: { a: earlierAgent, b: originalAgent } });
            expect(globalStore.get(model.activeAgentAtom).id).toBe("b");
            expect(globalStore.get(model.sessionListAtom)).toEqual([{ sessionId: "from-b" }]);

            globalStore.set(hoisted.fullConfigAtom, {
                agents: { a: earlierAgent, b: { ...originalAgent, enabled: false } },
            });
            expect(globalStore.get(model.activeAgentAtom).id).toBe("a");
            expect(globalStore.get(model.connAtom).status).toBe("disconnected");
            expect(globalStore.get(model.sessionIdAtom)).toBeNull();
            expect(globalStore.get(model.sessionAtom).usage).toBeNull();
            expect(globalStore.get(model.sessionListAtom)).toBeNull();

            reply({ sessions: [{ sessionId: "stale" }], nextCursor: "stale" });
            await oldHistory;
            expect(globalStore.get(model.sessionListAtom)).toBeNull();
            expect(globalStore.get(model.sessionListCursorAtom)).toBeNull();
        } finally {
            AgentModel.resetInstance();
            globalStore.set(hoisted.fullConfigAtom, originalConfig);
        }
    });
});

describe("reopening Wave tabs", () => {
    let originalConfig: unknown;
    const storage = new Map<string, string>();
    const connect = vi.mocked(RpcApi.AcpConnectCommand);
    const call = vi.mocked(RpcApi.AcpCallCommand);

    beforeEach(async () => {
        AgentModel.resetInstance();
        storage.clear();
        vi.stubGlobal("localStorage", {
            getItem: (key: string) => storage.get(key) ?? null,
            setItem: (key: string, value: string) => storage.set(key, value),
            removeItem: (key: string) => storage.delete(key),
        });
        originalConfig = globalStore.get(hoisted.fullConfigAtom);
        globalStore.set(hoisted.fullConfigAtom, { agents: { first: {}, second: {} } });
        const previous = AgentModel.getInstance();
        await previous.selectAgent("second");
        previous.handleEvent({
            kind: "session_update", sessionid: "sess-1",
            payload: { sessionUpdate: "session_info_update", cwd: "/project" },
        } as AcpEvent);
        previous.handleEvent({ kind: "closed" } as AcpEvent);
        AgentModel.resetInstance();
        connect.mockClear();
        call.mockClear();
    });

    afterEach(() => {
        AgentModel.resetInstance();
        globalStore.set(hoisted.fullConfigAtom, originalConfig);
        vi.unstubAllGlobals();
    });

    it("loads the last session once with its last working directory", async () => {
        connect.mockResolvedValueOnce({ connid: "restored", agentcapabilities: { loadSession: true } });
        const model = AgentModel.getInstance();
        await Promise.all([model.warmUp(), model.warmUp()]);
        expect(connect.mock.calls.map((args) => args[1].agentid)).toEqual(["second"]);
        expect(call.mock.calls.map((args) => args[1])).toEqual([{
            connid: "restored", method: "session/load",
            params: { sessionId: "sess-1", cwd: "/project", mcpServers: [] },
        }]);
        expect(model.getSessionCwd()).toBe("/project");
        expect(globalStore.get(model.sessionIdAtom)).toBe("sess-1");
    });

    it("falls back to the first agent and default directory after a failed load", async () => {
        connect.mockResolvedValueOnce({ connid: "failed", agentcapabilities: { loadSession: true } });
        call.mockRejectedValueOnce(new Error("missing session"));
        const model = AgentModel.getInstance();
        await model.warmUp();
        expect(connect.mock.calls.map((args) => args[1].agentid)).toEqual(["second", "first"]);
        expect(call.mock.calls.map((args) => args[1].method)).toEqual(["session/load", "session/new"]);
        expect(model.getSessionCwd()).toBe("/home/user");
        expect(globalStore.get(model.errorAtom)).toBeNull();
    });

    it("does not reuse another tab's session", async () => {
        const tab = atoms.staticTabId as import("jotai").PrimitiveAtom<string>;
        globalStore.set(tab, "tab-2");
        try {
            const model = AgentModel.getInstance();
            await model.warmUp();
            expect(connect.mock.calls.map((args) => args[1].agentid)).toEqual(["first"]);
            expect(model.getSessionCwd()).toBe("/home/user");
            expect(storage.size).toBe(2);
        } finally {
            globalStore.set(tab, "tab-1");
        }
    });

    it("forgets a session stopped manually", async () => {
        connect.mockResolvedValueOnce({ connid: "restored", agentcapabilities: { loadSession: true } });
        const model = AgentModel.getInstance();
        await model.warmUp();
        await model.disconnect();
        expect(storage.size).toBe(0);
        AgentModel.resetInstance();
        await AgentModel.getInstance().warmUp();
        expect(connect.mock.calls.map((args) => args[1].agentid)).toEqual(["second", "first"]);
    });

    it("skips a disabled saved agent", async () => {
        globalStore.set(hoisted.fullConfigAtom, { agents: { first: {}, second: { enabled: false } } });
        const model = AgentModel.getInstance();
        await model.warmUp();
        expect(connect.mock.calls.map((args) => args[1].agentid)).toEqual(["first"]);
        expect(model.getSessionCwd()).toBe("/home/user");
    });

    it("keeps an explicit switch when an old restore fails late", async () => {
        connect.mockResolvedValueOnce({ connid: "old", agentcapabilities: { loadSession: true } });
        let rejectLoad: (error: Error) => void;
        call.mockImplementationOnce(() => new Promise((_, reject) => { rejectLoad = reject; }));
        const model = AgentModel.getInstance();
        const loading = model.warmUp();
        await flush();
        await model.selectAgent("first");
        rejectLoad(new Error("cancelled"));
        await loading;
        expect(connect.mock.calls.map((args) => args[1].agentid)).toEqual(["second", "first"]);
        expect(globalStore.get(model.sessionIdAtom)).toBe("sess-1");
    });
});
