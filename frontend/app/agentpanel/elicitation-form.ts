// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 读取待答的 agent 请求和 elicitation 表单。
// [OUTPUT]: 整理有序问题、检查必填项并生成应答。
// [POS]: 将枚举中的自定义选项与配套输入框合并。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import type { AcpPendingRequest } from "./acptypes";

export type SchemaProperty = {
    type?: string;
    title?: string;
    description?: string;
    format?: string;
    enum?: string[];
    enumNames?: string[];
    oneOf?: { const: string; title?: string }[];
    default?: any;
};

type FieldChoice = { value: string; label: string };

export const CustomAnswerValue = Symbol("custom answer");
export type CustomChoice = {
    field: string;
    label: string;
    value: string | typeof CustomAnswerValue;
};

const CustomFieldHint = /\b(?:other|custom)\b|自定义|自己的|手动输入/i;
const CustomChoiceLabel =
    /^(?:other(?: answer)?|custom(?: answer)?|(?:enter|type|write) your own(?: answer)?|其他|其它|自定义(?:答案|回答)?|(?:输入|填写)?自己的(?:想法|答案|回答)|手动输入)[.!。！…]*$/i;

function propertyChoices(prop: SchemaProperty): FieldChoice[] {
    if (prop.oneOf?.length) {
        return prop.oneOf.map((option) => ({ value: option.const, label: option.title ?? option.const }));
    }
    return prop.enum?.map((value, index) => ({ value, label: prop.enumNames?.[index] ?? value })) ?? [];
}

function isFreeText(prop: SchemaProperty): boolean {
    return (prop.type == null || prop.type === "string") && propertyChoices(prop).length === 0;
}

function findCustomField(
    properties: Record<string, SchemaProperty>,
    required: string[],
    name: string,
    singleChoiceField: boolean,
    hasCustomOption: boolean
): string {
    const pairedKeys = hasCustomOption ? [name + "_other", name + "_answer"] : [name + "_other"];
    for (const key of pairedKeys) {
        if (properties[key] != null && !required.includes(key) && isFreeText(properties[key])) {
            return key;
        }
    }
    if (!singleChoiceField) {
        return null;
    }
    return Object.keys(properties).find((key) => {
        const prop = properties[key];
        return (
            key !== name &&
            !required.includes(key) &&
            isFreeText(prop) &&
            CustomFieldHint.test(`${prop.title ?? ""} ${prop.description ?? ""}`)
        );
    });
}

export function getElicitationFields(properties: Record<string, SchemaProperty>, required: string[]) {
    const fields = Object.entries(properties).map(([name, prop]) => ({
        name,
        prop,
        choices: propertyChoices(prop),
        custom: null as CustomChoice | null,
    }));
    const singleChoiceField = fields.filter(({ choices }) => choices.length > 0).length === 1;
    const companions = new Set<string>();
    for (const field of fields) {
        if (field.choices.length === 0) {
            continue;
        }
        const isCustomChoice = ({ value, label }: FieldChoice) =>
            (typeof label === "string" && CustomChoiceLabel.test(label.trim())) ||
            (typeof value === "string" && CustomChoiceLabel.test(value.trim())) ||
            value === "__other__";
        const aliases = field.choices.filter(isCustomChoice);
        const explicit = aliases.find(({ value }) => value === field.prop.default) ?? aliases[0];
        const companion = findCustomField(properties, required, field.name, singleChoiceField, explicit != null);
        if (companion == null) {
            continue;
        }
        if (explicit != null) {
            field.custom = { field: companion, ...explicit };
            field.choices = field.choices.filter((choice) => !isCustomChoice(choice));
        } else if (!required.includes(field.name)) {
            field.custom = { field: companion, label: "Custom answer", value: CustomAnswerValue };
        }
        if (field.custom != null) {
            companions.add(companion);
        }
    }
    const visible = fields.filter(({ name }) => !companions.has(name));
    const byName = new Map(visible.map((field) => [field.name, field]));
    // 服务端可能重排 properties 的对象键。整组必答题使用 required 中的题序。
    if (
        required.length === visible.length &&
        new Set(required).size === visible.length &&
        required.every((name) => byName.has(name))
    ) {
        return required.map((name) => byName.get(name));
    }
    return visible;
}

type ElicitationFields = ReturnType<typeof getElicitationFields>;

export function canSubmitElicitation(
    fields: ElicitationFields,
    required: string[],
    values: Record<string, any>
): boolean {
    return fields.every(({ name, custom }) => {
        const value = values[name];
        if (custom != null && value === custom.value) {
            return typeof values[custom.field] === "string" && values[custom.field].trim().length > 0;
        }
        return !required.includes(name) || (value != null && value !== "");
    });
}

export function getElicitationContent(fields: ElicitationFields, values: Record<string, any>): Record<string, any> {
    const entries: [string, any][] = [];
    for (const { name, custom } of fields) {
        const value = values[name];
        if (value != null && value !== CustomAnswerValue) {
            entries.push([name, value]);
        }
        if (custom != null && value === custom.value) {
            entries.push([custom.field, values[custom.field]]);
        }
    }
    return Object.fromEntries(entries);
}

export function isUrlElicitation(request: AcpPendingRequest): boolean {
    return request.params?.mode === "url" || request.params?.url != null;
}
