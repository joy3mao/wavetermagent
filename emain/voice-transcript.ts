// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 接收语音引擎返回的语言代码和转写文本。
// [OUTPUT]: 返回简体中文与英文草稿，或空文本。
// [POS]: 限定听写结果的语言。检测偏离时使用指定语言重试。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import { Converter } from "opencc-js/t2cn";

type DictationLanguage = "auto" | "zh" | "en";
type DictationResult = { result: string; language?: string };

const toSimplified = Converter({ from: "t", to: "cn" });
const UnsupportedScript = /[^\p{Script=Han}\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u;

export async function transcribeDictation(
    transcribe: (language: DictationLanguage) => Promise<DictationResult>
): Promise<string> {
    const detected = await transcribe("auto");
    let text = detected.result.trim();
    const supportedLanguage = detected.language === "zh" || detected.language === "en";
    if (!supportedLanguage || UnsupportedScript.test(text)) {
        const language = detected.language === "en" ? "en" : "zh";
        text = (await transcribe(language)).result.trim();
    }
    if (!text || UnsupportedScript.test(text) || /^(?:\[BLANK_AUDIO\]\s*)+$/i.test(text)) {
        return "";
    }
    return toSimplified(text);
}
