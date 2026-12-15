// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 为听写逻辑提供模拟识别结果。
// [OUTPUT]: 验证中英文和不支持的语言如何进入草稿。
// [POS]: 覆盖简体转换、英文透传与普通话重试。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import { describe, expect, it, vi } from "vitest";
import { transcribeDictation } from "./voice-transcript";

describe("transcribeDictation", () => {
    it("converts traditional Chinese and preserves English in a mixed draft", async () => {
        const transcribe = vi.fn().mockResolvedValue({ language: "zh", result: " 請檢查日誌，再執行 npm test。 " });
        await expect(transcribeDictation(transcribe)).resolves.toBe("请检查日志，再执行 npm test。");
        expect(transcribe.mock.calls).toEqual([["auto"]]);
    });

    it("keeps English from a supported detection", async () => {
        const transcribe = vi.fn().mockResolvedValue({ language: "en", result: "Please check the logs." });
        await expect(transcribeDictation(transcribe)).resolves.toBe("Please check the logs.");
        expect(transcribe.mock.calls).toEqual([["auto"]]);
    });

    it("retries unsupported language detections in Mandarin", async () => {
        const transcribe = vi
            .fn()
            .mockResolvedValueOnce({ language: "ja", result: "ログを確認してください。" })
            .mockResolvedValueOnce({ language: "zh", result: "請檢查日誌。" });
        await expect(transcribeDictation(transcribe)).resolves.toBe("请检查日志。");
        expect(transcribe.mock.calls).toEqual([["auto"], ["zh"]]);
    });

    it("discards unsupported script even if the recognizer reports a supported language", async () => {
        const transcribe = vi.fn().mockResolvedValue({ language: "zh", result: "ログを確認してください。" });
        await expect(transcribeDictation(transcribe)).resolves.toBe("");
        expect(transcribe.mock.calls).toEqual([["auto"], ["zh"]]);
    });

    it("drops the empty recording marker", async () => {
        await expect(
            transcribeDictation(async () => ({ language: "en", result: "[BLANK_AUDIO]" }))
        ).resolves.toBe("");
    });
});
