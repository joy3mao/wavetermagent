// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 使用 ACP 会话状态和 Agent 面板的纯函数。
 * [OUTPUT]: 验证会话更新、时间线分组和以 K 显示的上下文用量。
 * [POS]: 覆盖 Agent 面板的状态转换与显示格式。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

import { describe, expect, it } from "vitest";
import {
    HistoryTimeline,
    appendUserMessage,
    applySessionUpdate,
    copyableReplyIds,
    formatUsage,
    groupTimeline,
    memoOfSession,
    optionChoices,
    optionValueName,
    seedSessionState,
    shouldShowModes,
    splitConfigOptions,
    usagePercent,
    visibleConfigOptions,
    workspaceCandidates,
} from "./acp-reducer";
import { makeEmptySessionState, type AcpSessionUpdate, type SessionState, type TimelineItem } from "./acptypes";
import { completeDirInput, withWorkingDir } from "./agent-fileopen";
import { blocksToText } from "./agentcontent";
import { isClaudeAgent } from "./agenticon";
import { describeCapabilities } from "./agentinfo";
import { diffLines, trimDiffContext } from "./linediff";

function run(updates: AcpSessionUpdate[], start: SessionState = makeEmptySessionState()): SessionState {
    return updates.reduce(applySessionUpdate, start);
}

const text = (t: string) => ({ type: "text", text: t });

it("rebuilds a long history in order, including late tool patches and the next live message ID", () => {
    const history = new HistoryTimeline();
    const updates: AcpSessionUpdate[] = [
        { sessionUpdate: "tool_call", toolCallId: "old", title: "read" },
        ...Array.from({ length: 3000 }, (_, i) => ({
            sessionUpdate: i % 2 ? "agent_message_chunk" : "user_message_chunk", content: text(String(i)),
        })),
        { sessionUpdate: "agent_message_chunk", content: text("tail") },
        { sessionUpdate: "tool_call_update", toolCallId: "old", status: "completed" },
        { sessionUpdate: "notice", title: "done" },
    ];
    updates.forEach(update => expect(history.append(update)).toBe(true));
    const expected = run(updates);
    expect(history.items).toEqual(expected.items);
    expect(history.nextItemSeq).toBe(expected.nextItemSeq);
});

describe("applySessionUpdate", () => {
    it("merges consecutive text chunks of one message and splits on kind change", () => {
        const state = run([
            { sessionUpdate: "agent_thought_chunk", content: text("think ") },
            { sessionUpdate: "agent_thought_chunk", content: text("more") },
            { sessionUpdate: "agent_message_chunk", content: text("Hel") },
            { sessionUpdate: "agent_message_chunk", content: text("lo") },
        ]);
        expect(state.items.map((i) => i.kind)).toEqual(["thought", "assistant"]);
        expect((state.items[0] as any).blocks).toEqual([text("think more")]);
        expect((state.items[1] as any).blocks).toEqual([text("Hello")]);
    });

    it("starts a new message when the messageId changes and keeps non-text blocks separate", () => {
        const state = run([
            { sessionUpdate: "agent_message_chunk", messageId: "a", content: text("one") },
            { sessionUpdate: "agent_message_chunk", messageId: "b", content: text("two") },
            {
                sessionUpdate: "agent_message_chunk",
                messageId: "b",
                content: { type: "image", data: "AA", mimeType: "image/png" },
            },
            { sessionUpdate: "agent_message_chunk", messageId: "b", content: text("three") },
        ]);
        expect(state.items).toHaveLength(2);
        expect((state.items[1] as any).blocks.map((b: any) => b.type)).toEqual(["text", "image", "text"]);
    });

    it("applies tool_call_update as a patch where omitted and null fields stay unchanged", () => {
        const state = run([
            {
                sessionUpdate: "tool_call",
                toolCallId: "t1",
                title: "Read file",
                kind: "read",
                locations: [{ path: "/a.ts" }],
            },
            { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress", title: null },
            {
                sessionUpdate: "tool_call_update",
                toolCallId: "t1",
                status: "completed",
                content: [{ type: "content", content: text("ok") }],
            },
        ]);
        expect(state.items).toHaveLength(1);
        const tool = (state.items[0] as any).toolCall;
        expect(tool).toMatchObject({
            title: "Read file",
            kind: "read",
            status: "completed",
            locations: [{ path: "/a.ts" }],
        });
        expect(tool.content).toHaveLength(1);
    });

    it("creates a tool item from an update that arrives without a prior tool_call", () => {
        const state = run([{ sessionUpdate: "tool_call_update", toolCallId: "t9", status: "failed" }]);
        expect((state.items[0] as any).toolCall).toMatchObject({ toolCallId: "t9", status: "failed", kind: "other" });
    });

    it("tracks plan, commands, modes, config options, usage, and title", () => {
        const start = { ...makeEmptySessionState(), modes: { currentModeId: "ask", availableModes: [] } };
        const state = run(
            [
                { sessionUpdate: "plan", entries: [{ content: "step", priority: "high", status: "pending" }] },
                { sessionUpdate: "available_commands_update", availableCommands: [{ name: "init" }] },
                { sessionUpdate: "current_mode_update", currentModeId: "code" },
                {
                    sessionUpdate: "config_option_update",
                    configOptions: [{ id: "model", name: "Model", type: "select", currentValue: "x" }],
                },
                { sessionUpdate: "usage_update", used: 10, size: 100 },
                { sessionUpdate: "session_info_update", title: "My session" },
                { sessionUpdate: "some_future_update", anything: 1 },
            ],
            start
        );
        expect(state.plan).toHaveLength(1);
        expect(state.commands[0].name).toBe("init");
        expect(state.modes.currentModeId).toBe("code");
        expect(state.configOptions[0].id).toBe("model");
        expect(state.usage).toMatchObject({ used: 10, size: 100 });
        expect(state.title).toBe("My session");
        expect(state.items).toHaveLength(0);
    });

    it("handles plan_update variants and plan_removed", () => {
        let state = run([{ sessionUpdate: "plan_update", plan: { type: "markdown", content: "# plan" } }]);
        expect(state.planMarkdown).toBe("# plan");
        state = run(
            [
                {
                    sessionUpdate: "plan_update",
                    plan: { type: "items", entries: [{ content: "a", priority: "low", status: "completed" }] },
                },
            ],
            state
        );
        expect(state.planMarkdown).toBeNull();
        expect(state.plan).toHaveLength(1);
        state = run([{ sessionUpdate: "plan_removed", planId: "p" }], state);
        expect(state.plan).toHaveLength(0);
    });
});

describe("groupTimeline", () => {
    it("folds each run of thoughts and tool calls into one work group", () => {
        let state = appendUserMessage(makeEmptySessionState(), [{ type: "text", text: "hi" }]);
        state = run(
            [
                { sessionUpdate: "agent_thought_chunk", content: text("hmm") },
                { sessionUpdate: "tool_call", toolCallId: "t1", title: "a" },
                { sessionUpdate: "tool_call", toolCallId: "t2", title: "b" },
                { sessionUpdate: "agent_message_chunk", content: text("done") },
                { sessionUpdate: "tool_call", toolCallId: "t3", title: "c" },
            ],
            state
        );
        const groups = groupTimeline(state.items);
        expect(groups.map((g) => g.kind)).toEqual(["item", "work", "item", "work"]);
        expect(groups[1]).toMatchObject({ toolCount: 2, thoughtCount: 1 });
        expect(groups[3]).toMatchObject({ toolCount: 1, thoughtCount: 0 });
    });
});

describe("copyableReplyIds", () => {
    const items: TimelineItem[] = [
        { kind: "user", id: "prompt-1", blocks: [] },
        { kind: "assistant", id: "interim", blocks: [] },
        { kind: "tool", id: "tool-1", toolCall: { toolCallId: "tool-1" } },
        { kind: "assistant", id: "reply-1", blocks: [] },
        { kind: "notice", id: "note-1", severity: "info", title: "Finished" },
        { kind: "user", id: "prompt-2", blocks: [] },
        { kind: "assistant", id: "reply-2", blocks: [] },
        { kind: "tool", id: "tool-2", toolCall: { toolCallId: "tool-2" } },
    ];

    it("selects the final reply for each completed turn across tool output and notices", () => {
        expect(copyableReplyIds(items, false)).toEqual(new Set(["reply-1", "reply-2"]));
    });

    it("keeps past replies copyable while the current turn streams", () => {
        expect(copyableReplyIds(items, true)).toEqual(new Set(["reply-1"]));
    });
});

describe("diffLines", () => {
    it("marks added, removed, and unchanged lines", () => {
        const diff = diffLines("a\nb\nc", "a\nx\nc\nd");
        expect(diff.map((l) => l.op + l.text)).toEqual([" a", "-b", "+x", " c", "+d"]);
    });

    it("treats a missing old text as an all-added file and elides distant context", () => {
        expect(diffLines("", "a\nb").every((l) => l.op === "+")).toBe(true);
        const lines = Array.from({ length: 20 }, (_, i) => "l" + i);
        const changed = [...lines];
        changed[10] = "changed";
        const trimmed = trimDiffContext(diffLines(lines.join("\n"), changed.join("\n")), 1);
        expect(trimmed.filter((l) => l != null).map((l) => l.op + l.text)).toEqual([" l9", "-l10", "+changed", " l11"]);
    });
});

describe("withWorkingDir", () => {
    const term: BlockDef = { meta: { view: "term", controller: "shell" } };
    const files: BlockDef = { meta: { view: "preview", file: "~" } };

    it("points a plain terminal and the default file browser at the directory", () => {
        expect(withWorkingDir(term, "/work/proj").meta["cmd:cwd"]).toBe("/work/proj");
        expect(withWorkingDir(files, "/work/proj").meta.file).toBe("/work/proj");
    });

    it("leaves blocks that already choose their own target, and the no-directory case", () => {
        const pinned: BlockDef = { meta: { view: "term", controller: "shell", "cmd:cwd": "/elsewhere" } };
        const remote: BlockDef = { meta: { view: "term", controller: "shell", connection: "user@host" } };
        const doc: BlockDef = { meta: { view: "preview", file: "/tmp/readme.md" } };
        const web: BlockDef = { meta: { view: "web", url: "https://example.com" } };
        for (const def of [pinned, remote, doc, web]) {
            expect(withWorkingDir(def, "/work/proj")).toBe(def);
        }
        expect(withWorkingDir(term, null)).toBe(term);
    });
});

describe("shouldShowModes", () => {
    const modes = { currentModeId: "agent", availableModes: [{ id: "agent", name: "Agent [Approve]" }] };
    const option = (category: string) => ({
        id: category,
        name: category,
        category,
        type: "select" as const,
        currentValue: "x",
    });

    it("keeps the agent's modes beside config options of other categories", () => {
        const state = { ...makeEmptySessionState(), modes, configOptions: [option("model"), option("safety")] };
        expect(shouldShowModes(state)).toBe(true);
    });

    it("shows the agent's safety option and leaves automatic compaction out of the input bar", () => {
        const options = [option("model"), option("context"), option("safety"), option("thought_level")];
        const state = { ...makeEmptySessionState(), configOptions: options };
        expect(visibleConfigOptions(state).map((o) => o.id)).toEqual(["model", "safety", "thought_level"]);
    });

    it("hides the modes only when a config option of category mode replaces them, or none exist", () => {
        expect(shouldShowModes({ ...makeEmptySessionState(), modes, configOptions: [option("mode")] })).toBe(false);
        expect(shouldShowModes(makeEmptySessionState())).toBe(false);
        expect(shouldShowModes({ ...makeEmptySessionState(), modes: { currentModeId: "a", availableModes: [] } })).toBe(
            false
        );
    });
});

describe("describeCapabilities", () => {
    it("lists only what the agent declared", () => {
        const caps = {
            loadSession: true,
            promptCapabilities: { image: true, audio: false },
            sessionCapabilities: { list: {}, close: {} },
        };
        expect(describeCapabilities(caps)).toEqual(["load session", "list sessions", "close session", "images"]);
        expect(describeCapabilities({})).toEqual([]);
        expect(describeCapabilities(null)).toEqual([]);
    });
});

describe("option bar helpers", () => {
    const select = (id: string, category: string, currentValue: string, options: any[]) => ({
        id,
        name: id,
        category,
        type: "select" as const,
        currentValue,
        options,
    });
    const modelOption = select("model", "model", "m2", [
        { value: "m1", name: "Model One" },
        { group: "g", name: "Group", options: [{ value: "m2", name: "Model Two" }] },
    ]);
    const thinkingOption = select("thinking", "thought_level", "high", [{ value: "high", name: "High" }]);

    it("pairs the model with the thinking level and leaves hidden categories out of the rest", () => {
        const extra = select("style", "other", "a", [{ value: "a", name: "A" }]);
        const hidden = select("context", "context", "x", []);
        const state = { ...makeEmptySessionState(), configOptions: [thinkingOption, extra, hidden, modelOption] };
        const split = splitConfigOptions(state);
        expect(split.modelOption.id).toBe("model");
        expect(split.thinkingOption.id).toBe("thinking");
        expect(split.others.map((o) => o.id)).toEqual(["style"]);
    });

    it("has no thinking option when the agent offers none for the current model", () => {
        const split = splitConfigOptions({ ...makeEmptySessionState(), configOptions: [modelOption] });
        expect(split.thinkingOption).toBeUndefined();
    });

    it("names the current value, looking inside groups, and falls back to the raw value", () => {
        expect(optionValueName(modelOption)).toBe("Model Two");
        expect(optionValueName({ ...modelOption, currentValue: "unlisted" })).toBe("unlisted");
    });

    it("flattens grouped choices", () => {
        expect(optionChoices(modelOption).map((c) => c.value)).toEqual(["m1", "m2"]);
        expect(optionChoices(null)).toEqual([]);
    });

    it("gives the context share as a bounded percentage", () => {
        expect(usagePercent({ used: 50000, size: 200000 })).toBe(25);
        expect(usagePercent({ used: 300000, size: 200000 })).toBe(100);
        expect(usagePercent({ used: 5, size: 0 })).toBeNull();
        expect(usagePercent(null)).toBeNull();
    });

    it("formats context usage and size in K", () => {
        expect(formatUsage({ used: 5, size: 200_000 })).toBe("0.005K / 200K (0%)");
        expect(formatUsage({ used: 12_345, size: 200_000 })).toBe("12.3K / 200K (6%)");
        expect(formatUsage({ used: 0, size: 128_000 })).toBe("0K / 128K (0%)");
        expect(formatUsage({ used: 300_000, size: 1_000_000 })).toBe("300K / 1000K (30%)");
        expect(formatUsage({ used: 1_234_567, size: 20_000_000 })).toBe("1235K / 20000K (6%)");
        expect(formatUsage({ used: 5, size: 0 })).toBeNull();
        expect(formatUsage(null)).toBeNull();
    });
});

describe("blocksToText", () => {
    it("joins prose and describes what cannot be pasted as text", () => {
        expect(
            blocksToText([
                { type: "text", text: "first" },
                { type: "text", text: "second" },
            ])
        ).toBe("first\n\nsecond");
        expect(blocksToText([{ type: "text", text: "   " }])).toBe("");
        expect(blocksToText(null)).toBe("");
        expect(
            blocksToText([
                { type: "resource_link", uri: "file:///tmp/a.ts", name: "a.ts" },
                { type: "image", data: "x", mimeType: "image/png", uri: "file:///tmp/a.png" },
                { type: "audio", data: "y", mimeType: "audio/wav" },
                { type: "resource", resource: { uri: "file:///tmp/b.md", text: "# b" } },
            ])
        ).toBe("a.ts\n\n[image: file:///tmp/a.png]\n\n[audio]\n\nfile:///tmp/b.md");
    });
});

describe("isClaudeAgent", () => {
    it("picks the Claude mark for the native driver or an explicit claude icon", () => {
        const base = { id: "a", "display:name": "A" };
        expect(isClaudeAgent({ ...base, type: "claude" })).toBe(true);
        expect(isClaudeAgent({ ...base, cmd: "claude-agent-acp", "display:icon": "claude" })).toBe(true);
        expect(isClaudeAgent({ ...base, cmd: "tinyclaw-acp", "display:icon": "robot" })).toBe(false);
        expect(isClaudeAgent(null)).toBe(false);
    });
});

describe("workspaceCandidates", () => {
    it("lists the current workspace, the terminal directory, then earlier sessions, without repeats", () => {
        const sessions = [
            { sessionId: "1", cwd: "/work/b" },
            { sessionId: "2", cwd: "/work/a" },
            { sessionId: "3", cwd: "/work/c" },
            { sessionId: "4" },
        ];
        expect(workspaceCandidates("/work/a", "/work/b", sessions)).toEqual([
            { path: "/work/a", source: "current" },
            { path: "/work/b", source: "terminal" },
            { path: "/work/c", source: "recent" },
        ]);
        expect(workspaceCandidates("/home", null, null)).toEqual([{ path: "/home", source: "current" }]);
    });
});

describe("completeDirInput", () => {
    const names = ["projects", "private", "Pictures", ".config", "docs"];

    it("completes a single match fully and adds a slash for the next level", () => {
        expect(completeDirInput("~/do", names)).toEqual({ completed: "~/docs/", matches: ["docs"] });
    });

    it("completes several matches to their common prefix and lists them", () => {
        const result = completeDirInput("/home/p", names);
        expect(result.completed).toBe("/home/pr");
        expect(result.matches).toEqual(["private", "projects"]);
    });

    it("falls back to a case-insensitive match and adopts the name's real case", () => {
        expect(completeDirInput("~/pic", names).completed).toBe("~/Pictures/");
    });

    it("lists every visible directory for an empty prefix and keeps hidden ones for a dot prefix", () => {
        expect(completeDirInput("~/", names).matches).toEqual(["docs", "Pictures", "private", "projects"]);
        expect(completeDirInput("~/.c", names).completed).toBe("~/.config/");
    });

    it("leaves the input alone when nothing matches", () => {
        expect(completeDirInput("~/zzz", names)).toEqual({ completed: "~/zzz", matches: [] });
    });
});

describe("reopening a session", () => {
    const commands = [{ name: "compact" }];
    const usage = { used: 64255, size: 300000 };

    it("starts from what was remembered of that session, without its messages", () => {
        let state = appendUserMessage(makeEmptySessionState(), [{ type: "text", text: "hi" }]);
        state = { ...state, commands, usage, title: "old" };
        const seeded = seedSessionState(memoOfSession(state), [{ name: "other" }]);
        expect(seeded.commands).toEqual(commands);
        expect(seeded.usage).toEqual(usage);
        expect(seeded.items).toEqual([]);
        expect(seeded.title).toBeNull();
    });

    it("falls back to the agent's last known commands for a session not seen before", () => {
        const seeded = seedSessionState(undefined, commands);
        expect(seeded.commands).toEqual(commands);
        expect(seeded.usage).toBeNull();
        expect(seedSessionState(undefined, undefined).commands).toEqual([]);
    });

    it("uses the fallback commands when the remembered list is empty, and lets agent updates replace the seed", () => {
        const memo = memoOfSession({ ...makeEmptySessionState(), usage });
        let seeded = seedSessionState(memo, commands);
        expect(seeded.commands).toEqual(commands);
        seeded = applySessionUpdate(seeded, { sessionUpdate: "usage_update", used: 1, size: 2 });
        seeded = applySessionUpdate(seeded, { sessionUpdate: "available_commands_update", availableCommands: [] });
        expect(seeded.usage).toMatchObject({ used: 1, size: 2 });
        expect(seeded.commands).toEqual([]);
    });
});
