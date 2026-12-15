// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 使用 agentvoice 的草稿插入逻辑。
 * [OUTPUT]: 验证选区替换和中英文光标行为。
 * [POS]: 覆盖语音转写写入草稿的行为。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

import { describe, expect, it, vi } from "vitest";
import { insertDictation } from "./agentvoice";

vi.mock("@/app/store/global", () => ({ getApi: vi.fn() }));

describe("insertDictation", () => {
    it("replaces a selection and places the cursor after the transcript", () => {
        expect(insertDictation("请替换这里。", 1, 5, "检查日志")).toEqual({
            text: "请检查日志。",
            cursor: 5,
        });
    });

    it("separates adjacent English words", () => {
        expect(insertDictation("RunTests", 3, 3, "unit")).toEqual({ text: "Run unit Tests", cursor: 9 });
    });

    it("keeps surrounding spaces and punctuation", () => {
        expect(insertDictation("Run , please", 4, 4, "tests")).toEqual({ text: "Run tests, please", cursor: 9 });
    });
});
