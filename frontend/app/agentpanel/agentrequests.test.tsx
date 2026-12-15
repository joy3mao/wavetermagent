// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 渲染带多个问题的 ACP 表单。
// [OUTPUT]: 验证标签、面板和提交按钮的初始状态。
// [POS]: 覆盖 Agent Panel 多题表单界面。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import { createStore, Provider } from "jotai";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AgentModel } from "./agent-model";
import { AgentRequests } from "./agentrequests";

vi.mock("@/app/store/global", () => ({ openLink: vi.fn() }));
vi.mock("./agentcontent", () => ({ AgentMarkdown: () => null }));
vi.mock("./agenttoolcall", () => ({ ToolCallView: () => null }));
vi.mock("./agent-model", async () => {
    const { atom } = await import("jotai");
    const model = { pendingRequestsAtom: atom([]) };
    return { AgentModel: { getInstance: () => model } };
});

describe("agent question tabs", () => {
    it("shows the first question and keeps one submit button for the entire request", () => {
        const store = createStore();
        store.set(AgentModel.getInstance().pendingRequestsAtom, [
            {
                requestId: "questions",
                method: "elicitation/create",
                params: {
                    requestedSchema: {
                        properties: {
                            q1: { title: "First question", enum: ["One"] },
                            q2: { title: "Second question", enum: ["Two"], default: "Two" },
                        },
                        required: ["q1", "q2"],
                    },
                },
            },
        ]);
        const markup = renderToStaticMarkup(
            <Provider store={store}>
                <AgentRequests />
            </Provider>
        );
        expect(markup.match(/role="tab"/g)).toHaveLength(2);
        expect(markup).toContain('aria-label="Question 1" aria-selected="true"');
        expect(markup).toContain('aria-label="Question 2, answered" aria-selected="false"');
        expect(markup.match(/role="tabpanel"[^>]+hidden=""/g)).toHaveLength(1);
        expect(markup.match(/Submit answers/g)).toHaveLength(1);
        expect(markup).toMatch(/<button[^>]+disabled=""[^>]*>Submit answers/);
    });
});
