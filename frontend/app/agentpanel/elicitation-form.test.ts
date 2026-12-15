// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 使用 ACP 枚举和 Codex 自定义答案的表单样本。
// [OUTPUT]: 验证选项数量、提交条件及应答内容。
// [POS]: 覆盖 Agent Panel 的 elicitation 表单转换。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import { describe, expect, it } from "vitest";
import {
    canSubmitElicitation,
    CustomAnswerValue,
    getElicitationContent,
    getElicitationFields,
} from "./elicitation-form";

describe("elicitation form choices", () => {
    it("uses the agent's localized custom choice once and submits its enum value", () => {
        const fields = getElicitationFields(
            {
                selected: {
                    enum: ["chart", "explain", "other", "custom"],
                    enumNames: ["柱状图", "是别的意思，我描述一下", "输入自己的想法", "Custom answer"],
                },
                comment: { type: "string", title: "输入自己的想法" },
            },
            ["selected"]
        );

        expect(fields).toHaveLength(1);
        expect(fields[0].choices.map((choice) => choice.label)).toEqual(["柱状图", "是别的意思，我描述一下"]);
        expect(fields[0].custom).toEqual({ field: "comment", value: "other", label: "输入自己的想法" });
        expect(canSubmitElicitation(fields, ["selected"], { selected: "other", comment: " " })).toBe(false);
        const values = { selected: "other", comment: "我的回答" };
        expect(canSubmitElicitation(fields, ["selected"], values)).toBe(true);
        expect(getElicitationContent(fields, values)).toEqual(values);
        expect(getElicitationContent(fields, { ...values, selected: "chart" })).toEqual({ selected: "chart" });
    });

    it("keeps Codex's own-answer field when the choices do not contain it", () => {
        const fields = getElicitationFields(
            {
                question0: { oneOf: [{ const: "fixed", title: "Fixed answer" }] },
                question0_other: { type: "string", format: "password" },
            },
            []
        );
        expect(fields[0].custom?.value).toBe(CustomAnswerValue);
        expect(canSubmitElicitation(fields, [], { question0: CustomAnswerValue })).toBe(false);
        expect(getElicitationContent(fields, { question0: CustomAnswerValue, question0_other: "answer" })).toEqual({
            question0_other: "answer",
        });
    });

    it("keeps required enums and independent text inputs when there is no custom choice", () => {
        const fields = getElicitationFields(
            { choice: { enum: ["Use other settings"] }, choice_other: { type: "string", title: "Custom notes" } },
            ["choice"]
        );
        expect(fields.map((field) => field.name)).toEqual(["choice", "choice_other"]);
        expect(fields[0].choices[0].value).toBe("Use other settings");
        expect(fields[0].custom).toBeNull();
    });
});

describe("elicitation question groups", () => {
    it("renders TinyClaw's numbered questions and reveals only the selected custom inputs", () => {
        const options = {
            oneOf: [
                { const: "1", title: "选项" },
                { const: "custom", title: "输入自己的想法" },
            ],
        };
        const text = { type: "string", title: "自定义回答" };
        const required = ["q1", "q2", "q10"];
        const fields = getElicitationFields(
            { q1: options, q10: options, q10_answer: text, q1_answer: text, q2: options, q2_answer: text },
            required
        );
        expect(fields.map(({ name }) => name)).toEqual(required);
        expect(fields.map(({ custom }) => custom?.field)).toEqual(["q1_answer", "q2_answer", "q10_answer"]);
        const values = { q1: "1", q1_answer: "旧草稿", q2: "custom", q10: "1" };
        expect(canSubmitElicitation(fields, required, values)).toBe(false);
        const completed = { ...values, q2_answer: "自定义答案" };
        expect(canSubmitElicitation(fields, required, completed)).toBe(true);
        expect(getElicitationContent(fields, completed)).toEqual({
            q1: "1",
            q2: "custom",
            q2_answer: "自定义答案",
            q10: "1",
        });
    });

    it("checks each question and returns all answers under their original schema keys", () => {
        const required = ["chart", "period"];
        const fields = getElicitationFields(
            { chart: { enum: ["bar", "line"] }, period: { type: "integer" }, showLabels: { type: "boolean" } },
            required
        );
        expect(canSubmitElicitation(fields, required, { chart: "bar", showLabels: false })).toBe(false);
        const answers = { chart: "bar", period: 0, showLabels: false };
        expect(canSubmitElicitation(fields, required, answers)).toBe(true);
        expect(getElicitationContent(fields, answers)).toEqual(answers);
    });
});
