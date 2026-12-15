// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 依赖 AgentModel 的 pendingRequestsAtom、authRequiredAtom 与 respond/authenticate/clearPlan；依赖 ./agenttoolcall 展示待授权的工具调用；依赖 ./elicitation-form 整理表单选项
 * [OUTPUT]: 导出 AgentRequests（权限请求、elicitation 表单与 URL）、AgentAuthPrompt、AgentPlan
 * [POS]: agentpanel 中"agent 等用户"的全部界面。位于时间线与输入框之间；多题表单通过标签页切换。问题共用提交按钮。按原请求 ID 返回答案。AgentPlan 标题行带清空按钮，可清掉当前任务列表
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

import { openLink } from "@/app/store/global";
import { cn } from "@/util/util";
import { useAtomValue } from "jotai";
import { memo, useId, useState } from "react";
import type { AcpPendingRequest, AcpPermissionOption } from "./acptypes";
import { AgentModel } from "./agent-model";
import { AgentMarkdown } from "./agentcontent";
import { ToolCallView } from "./agenttoolcall";
import {
    canSubmitElicitation,
    getElicitationContent,
    getElicitationFields,
    isUrlElicitation,
    type CustomChoice,
    type SchemaProperty,
} from "./elicitation-form";

const AllowButtonClass = "bg-accent/80 text-primary hover:bg-accent";
const RejectButtonClass = "bg-zinc-700 text-primary hover:bg-zinc-600";
const ButtonClass = "px-3 py-1.5 rounded-md text-[12px] transition-colors cursor-pointer border-0";
const FieldClass =
    "w-full px-2.5 py-1.5 rounded-md bg-zinc-900/60 border border-zinc-600 text-[12px] text-primary placeholder:text-muted focus:outline-none focus:border-accent/70 transition-colors";

function PermissionRequest({ request }: { request: AcpPendingRequest }) {
    const model = AgentModel.getInstance();
    const options: AcpPermissionOption[] = request.params?.options ?? [];
    const choose = (optionId: string) => {
        model.respond(request.requestId, { outcome: { outcome: "selected", optionId } });
    };
    return (
        <div className="mx-2 mb-2 p-2 rounded-md border border-yellow-600/60 bg-yellow-500/5">
            <div className="text-[12px] text-yellow-300 mb-1">
                <i className="fa-solid fa-shield-halved mr-1.5" />
                Permission required
            </div>
            {request.params?.toolCall && <ToolCallView toolCall={request.params.toolCall} />}
            {request.params?.message && (
                <p className="my-1 whitespace-pre-wrap text-[12px]">{request.params.message}</p>
            )}
            {request.params?.permissionDetails && (
                <pre className="my-1 max-h-40 overflow-auto whitespace-pre-wrap break-all text-[11px]">
                    {request.params.permissionDetails}
                </pre>
            )}
            <div className="flex flex-wrap gap-1.5 mt-2">
                {options.map((opt) => (
                    <button
                        key={opt.optionId}
                        type="button"
                        className={cn(ButtonClass, opt.kind.startsWith("allow") ? AllowButtonClass : RejectButtonClass)}
                        onClick={() => choose(opt.optionId)}
                    >
                        {opt.name}
                    </button>
                ))}
            </div>
        </div>
    );
}

function FieldLabel({ title, required }: { title: string; required: boolean }) {
    return (
        <div className="mb-1 flex items-baseline gap-1 text-[12px] font-medium text-secondary">
            <span className="break-words">{title}</span>
            {required && <span className="text-red-400">*</span>}
        </div>
    );
}

function RadioDot({ selected }: { selected: boolean }) {
    return (
        <span
            className={cn(
                "mt-[3px] flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border transition-colors",
                selected ? "border-accent" : "border-zinc-500 group-hover:border-zinc-400"
            )}
        >
            {selected && <span className="h-[7px] w-[7px] rounded-full bg-accent" />}
        </span>
    );
}

const ChoiceCardClass = (selected: boolean) =>
    cn(
        "group flex items-start gap-2 px-2.5 py-2 rounded-md border transition-colors cursor-pointer",
        selected
            ? "border-accent/60 bg-accent/10"
            : "border-zinc-700 bg-zinc-900/40 hover:border-zinc-500 hover:bg-zinc-800/60"
    );

function ChoiceField({
    title,
    required,
    hint,
    choices,
    value,
    custom,
    onChoose,
    onCustomChange,
}: {
    title: string;
    required: boolean;
    hint: string;
    choices: { value: string; label: string }[];
    value: any;
    custom: { choice: CustomChoice; prop: SchemaProperty; text: string };
    onChoose: (value: CustomChoice["value"]) => void;
    onCustomChange: (value: string) => void;
}) {
    const isCustom = custom != null && value === custom.choice.value;
    return (
        <div className="mt-2.5">
            <FieldLabel title={title} required={required} />
            <div className="flex max-h-64 flex-col gap-1 overflow-y-auto pr-0.5">
                {choices.map((choice) => {
                    const selected = value === choice.value;
                    return (
                        <div
                            key={choice.value}
                            className={ChoiceCardClass(selected)}
                            onClick={() => onChoose(choice.value)}
                        >
                            <RadioDot selected={selected} />
                            <span className="break-words text-[12px] leading-snug text-primary">{choice.label}</span>
                        </div>
                    );
                })}
                {custom != null && (
                    <div className={ChoiceCardClass(isCustom)} onClick={() => onChoose(custom.choice.value)}>
                        <RadioDot selected={isCustom} />
                        <div className="min-w-0 flex-1">
                            <div className="text-[12px] leading-snug text-primary">{custom.choice.label}</div>
                            {isCustom && (
                                <div className="mt-2">
                                    <input
                                        autoFocus
                                        className={FieldClass}
                                        type={custom.prop.format === "password" ? "password" : "text"}
                                        value={custom.text ?? ""}
                                        placeholder="Type your answer"
                                        onChange={(e) => onCustomChange(e.target.value)}
                                        onClick={(e) => e.stopPropagation()}
                                    />
                                    {custom.prop.description && (
                                        <div className="mt-1 text-[11px] text-muted">{custom.prop.description}</div>
                                    )}
                                </div>
                            )}
                        </div>
                    </div>
                )}
            </div>
            {hint && <div className="mt-1 text-[11px] text-muted">{hint}</div>}
        </div>
    );
}

function ElicitationField({
    name,
    prop,
    value,
    onChange,
}: {
    name: string;
    prop: SchemaProperty;
    value: any;
    onChange: (v: any) => void;
}) {
    if (prop.type === "boolean") {
        return (
            <input
                type="checkbox"
                className="cursor-pointer"
                checked={!!value}
                onChange={(e) => onChange(e.target.checked)}
            />
        );
    }
    const isNumber = prop.type === "number" || prop.type === "integer";
    return (
        <input
            type={isNumber ? "number" : prop.format === "password" ? "password" : "text"}
            className={FieldClass}
            value={value ?? ""}
            placeholder={name}
            onChange={(e) => onChange(isNumber && e.target.value !== "" ? Number(e.target.value) : e.target.value)}
        />
    );
}

function ElicitationQuestion({
    properties,
    required,
    field,
    values,
    setValue,
}: {
    properties: Record<string, SchemaProperty>;
    required: boolean;
    field: ReturnType<typeof getElicitationFields>[number];
    values: Record<string, any>;
    setValue: (name: string, value: any) => void;
}) {
    const { name, prop, choices, custom } = field;
    if (choices.length > 0 || custom != null) {
        return (
            <ChoiceField
                title={prop.title ?? name}
                required={required}
                hint={prop.description}
                choices={choices}
                value={values[name]}
                custom={
                    custom == null
                        ? null
                        : { choice: custom, prop: properties[custom.field], text: values[custom.field] }
                }
                onChoose={(value) => setValue(name, value)}
                onCustomChange={(value) => setValue(custom.field, value)}
            />
        );
    }
    return (
        <label className="mt-2.5 block">
            <FieldLabel title={prop.title ?? name} required={required} />
            <ElicitationField name={name} prop={prop} value={values[name]} onChange={(v) => setValue(name, v)} />
            {prop.description && <div className="mt-1 text-[11px] text-muted">{prop.description}</div>}
        </label>
    );
}

function ElicitationRequest({ request }: { request: AcpPendingRequest }) {
    const model = AgentModel.getInstance();
    const params = request.params ?? {};
    const properties: Record<string, SchemaProperty> = params.requestedSchema?.properties ?? {};
    const required: string[] = params.requestedSchema?.required ?? [];
    const fields = getElicitationFields(properties, required);
    const [values, setValues] = useState<Record<string, any>>(() =>
        Object.fromEntries(
            Object.entries(properties)
                .filter(([, prop]) => prop.default != null)
                .map(([name, prop]) => [name, prop.default])
        )
    );
    const tabId = useId();
    const [selectedQuestion, setSelectedQuestion] = useState(0);
    const activeQuestion = Math.min(selectedQuestion, fields.length - 1);
    const isUrlMode = isUrlElicitation(request);
    const grouped = !isUrlMode && fields.length > 1;
    const missing = !isUrlMode && !canSubmitElicitation(fields, required, values);

    const respond = (action: "accept" | "decline" | "cancel") => {
        const result =
            action === "accept" && !isUrlMode ? { action, content: getElicitationContent(fields, values) } : { action };
        model.respond(request.requestId, result);
    };
    return (
        <div className="mx-2 mb-2 shrink-0 overflow-hidden rounded-lg border border-accent/50 bg-accent/5 shadow-sm">
            <div className="flex items-center gap-2 border-b border-accent/25 bg-accent/10 px-3 py-1.5 text-[12px] text-accent">
                <i className="fa-solid fa-circle-question" />
                <span className="flex-1 truncate">
                    {params.source ? `${params.source} needs input` : "The agent needs input"}
                </span>
                {grouped && <span>{fields.length} questions</span>}
            </div>
            {grouped && (
                <div role="tablist" aria-label="Questions" className="flex gap-1.5 overflow-x-auto px-3 pt-2">
                    {fields.map((field, index) => {
                        const selected = index === activeQuestion;
                        const answered = canSubmitElicitation([field], [field.name], values);
                        return (
                            <button
                                key={field.name}
                                id={`${tabId}-tab-${index}`}
                                type="button"
                                role="tab"
                                aria-label={`Question ${index + 1}${answered ? ", answered" : ""}`}
                                aria-selected={selected}
                                aria-controls={`${tabId}-question-${index}`}
                                title={field.prop.title ?? field.name}
                                tabIndex={selected ? 0 : -1}
                                className={cn(
                                    "flex min-w-8 shrink-0 items-center justify-center gap-1.5 rounded-md border px-2 py-1 text-[12px] tabular-nums focus-visible:outline focus-visible:outline-accent",
                                    selected
                                        ? "border-accent/60 bg-accent/15 text-primary"
                                        : "border-zinc-700 text-secondary hover:border-zinc-500 hover:text-primary"
                                )}
                                onClick={() => setSelectedQuestion(index)}
                                onKeyDown={(event) => {
                                    const targets = {
                                        ArrowLeft: (index - 1 + fields.length) % fields.length,
                                        ArrowRight: (index + 1) % fields.length,
                                        Home: 0,
                                        End: fields.length - 1,
                                    };
                                    const key = event.key;
                                    if (
                                        key !== "ArrowLeft" &&
                                        key !== "ArrowRight" &&
                                        key !== "Home" &&
                                        key !== "End"
                                    ) {
                                        return;
                                    }
                                    const target = targets[key];
                                    event.preventDefault();
                                    event.stopPropagation();
                                    setSelectedQuestion(target);
                                    event.currentTarget.parentElement
                                        ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
                                        [target]?.focus();
                                }}
                            >
                                {index + 1}
                                {answered && (
                                    <i className="fa-solid fa-check text-[9px] text-accent" aria-hidden="true" />
                                )}
                            </button>
                        );
                    })}
                </div>
            )}
            <div className="max-h-64 overflow-y-auto px-3 py-2">
                {params.message && <AgentMarkdown text={params.message} className="text-[13px]" />}
                {isUrlMode ? (
                    <a
                        className="mt-1 block cursor-pointer break-all text-[12px] text-accent hover:underline"
                        onClick={() => openLink(params.url)}
                    >
                        {params.url}
                    </a>
                ) : (
                    fields.map((field, index) => (
                        <div
                            key={field.name}
                            id={grouped ? `${tabId}-question-${index}` : undefined}
                            role={grouped ? "tabpanel" : undefined}
                            aria-labelledby={grouped ? `${tabId}-tab-${index}` : undefined}
                            hidden={grouped && index !== activeQuestion}
                        >
                            <ElicitationQuestion
                                properties={properties}
                                field={field}
                                required={required.includes(field.name)}
                                values={values}
                                setValue={(name, value) => setValues((prev) => ({ ...prev, [name]: value }))}
                            />
                        </div>
                    ))
                )}
            </div>
            <div className="flex items-center justify-end gap-2 px-3 pb-2">
                <button
                    type="button"
                    className={cn(ButtonClass, RejectButtonClass)}
                    onClick={() => respond(grouped ? "cancel" : "decline")}
                >
                    {grouped ? "Cancel" : "Decline"}
                </button>
                <button
                    type="button"
                    disabled={missing}
                    className={cn(
                        ButtonClass,
                        AllowButtonClass,
                        missing && "opacity-40 cursor-default hover:bg-accent/80"
                    )}
                    onClick={() => respond("accept")}
                >
                    {isUrlMode ? "Done" : grouped ? "Submit answers" : "Submit"}
                </button>
            </div>
        </div>
    );
}

export const AgentRequests = memo(() => {
    const model = AgentModel.getInstance();
    const requests = useAtomValue(model.pendingRequestsAtom);
    if (requests.length === 0) {
        return null;
    }
    return (
        <div className="max-h-[50%] overflow-y-auto shrink-0">
            {requests.map((request) =>
                request.method === "session/request_permission" ? (
                    <PermissionRequest key={request.requestId} request={request} />
                ) : (
                    <ElicitationRequest key={request.requestId} request={request} />
                )
            )}
        </div>
    );
});
AgentRequests.displayName = "AgentRequests";

export const AgentAuthPrompt = memo(() => {
    const model = AgentModel.getInstance();
    const authRequired = useAtomValue(model.authRequiredAtom);
    const conn = useAtomValue(model.connAtom);
    if (!authRequired) {
        return null;
    }
    const methods = conn.authMethods ?? [];
    return (
        <div className="mx-2 mb-2 p-2 rounded-md border border-yellow-600/60 bg-yellow-500/5 shrink-0">
            <div className="text-[12px] text-yellow-300 mb-1">
                <i className="fa-solid fa-key mr-1.5" />
                This agent requires authentication
            </div>
            {methods.length === 0 && (
                <div className="text-[12px] text-secondary">
                    The agent offers no sign-in method here. Sign in with the agent's own CLI, then start a new session.
                </div>
            )}
            {methods.map((method) => (
                <div key={method.id} className="mt-1.5">
                    <button
                        type="button"
                        className={cn(ButtonClass, AllowButtonClass)}
                        onClick={() => model.authenticate(method.id)}
                    >
                        {method.name}
                    </button>
                    {method.description && <div className="mt-0.5 text-[11px] text-muted">{method.description}</div>}
                </div>
            ))}
        </div>
    );
});
AgentAuthPrompt.displayName = "AgentAuthPrompt";

const PlanStatusIcons = {
    pending: "fa-regular fa-circle text-gray-400",
    in_progress: "fa-solid fa-circle-half-stroke text-accent",
    completed: "fa-solid fa-circle-check text-green-500",
};

export const AgentPlan = memo(() => {
    const model = AgentModel.getInstance();
    const session = useAtomValue(model.sessionAtom);
    const [open, setOpen] = useState(true);
    const { plan, planMarkdown } = session;
    if (plan.length === 0 && !planMarkdown) {
        return null;
    }
    const done = plan.filter((entry) => entry.status === "completed").length;
    return (
        <div className="mx-2 mb-2 rounded-md border border-zinc-700 bg-zinc-800/40 shrink-0">
            <div
                className="flex items-center gap-2 px-2 py-1 cursor-pointer text-[12px] text-secondary"
                onClick={() => setOpen(!open)}
            >
                <i className={cn("fa w-3 text-[10px]", open ? "fa-chevron-down" : "fa-chevron-right")} />
                <i className="fa-solid fa-list-ol" />
                <span className="flex-1">Plan{plan.length > 0 && ` · ${done}/${plan.length}`}</span>
                <i
                    className="fa-solid fa-trash text-[10px] text-muted hover:text-red-400"
                    title="Clear the task list"
                    onClick={(e) => {
                        e.stopPropagation();
                        model.clearPlan();
                    }}
                />
            </div>
            {open && (
                <div className="px-2 pb-1.5 max-h-40 overflow-y-auto border-t border-zinc-700">
                    {planMarkdown && <AgentMarkdown text={planMarkdown} className="text-[12px]" />}
                    {plan.map((entry, idx) => (
                        <div key={idx} className="flex items-start gap-2 py-0.5 text-[12px]">
                            <i
                                className={cn(
                                    "w-4 mt-[2px] text-center",
                                    PlanStatusIcons[entry.status] ?? PlanStatusIcons.pending
                                )}
                            />
                            <span
                                className={cn(
                                    "flex-1",
                                    entry.status === "completed" ? "text-muted line-through" : "text-primary"
                                )}
                            >
                                {entry.content}
                            </span>
                            {entry.priority === "high" && <span className="text-[10px] text-red-400">high</span>}
                        </div>
                    ))}
                </div>
            )}
        </div>
    );
});
AgentPlan.displayName = "AgentPlan";
