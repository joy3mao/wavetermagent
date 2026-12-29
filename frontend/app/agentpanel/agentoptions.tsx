// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 依赖 AgentModel 的 sessionAtom 与 setMode/setConfigOption/applyModelSelection；依赖 acp-reducer 的 shouldShowModes、splitConfigOptions、optionChoices、usagePercent、formatUsage
 * [OUTPUT]: 导出 AgentOptions 组件
 * [POS]: 输入框下方的选项条。ACP、Claude Code、Codex 共用同一套芯片（OptionChip）：类别标签、选择值、上下文与额度条外观一致，只有内容随驱动变化。额度条填充已用比例，文字显示剩余比例。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

import { atoms } from "@/app/store/global";
import { uiText } from "@/util/ui-language";
import { cn } from "@/util/util";
import { useAtomValue } from "jotai";
import { memo, useState, type ReactNode } from "react";
import { formatUsage, optionChoices, optionValueName, shouldShowModes, splitConfigOptions, usagePercent } from "./acp-reducer";
import type { AcpConfigOption, AcpUsage, AgentRateLimits, AgentRateWindow } from "./acptypes";
import { AgentModel, type AgentConnState } from "./agent-model";

function useOptionText() {
    return uiText(useAtomValue(atoms.fullConfigAtom)?.settings?.["app:uilanguage"]);
}

const ChipClass =
    "flex items-center gap-1.5 h-7 min-w-0 max-w-full px-2 rounded-md border border-zinc-700/70 bg-zinc-900/60 text-[12px] leading-none whitespace-nowrap transition-colors hover:border-zinc-500";
const ChipLabelClass = "text-[10px] uppercase tracking-wider text-muted shrink-0 select-none";
const ChipSelectClass =
    "appearance-none bg-transparent text-primary text-[12px] leading-none pr-3.5 min-w-0 max-w-[160px] truncate cursor-pointer focus:outline-none [&>option]:bg-zinc-900 [&>option]:text-primary";
const MeterTrackClass = "h-1 rounded-full bg-zinc-700 overflow-hidden shrink-0";
const UsageWarnPercent = 90;

const optionLabels: Record<string, string> = {
    model: "Model",
    thought_level: "Thinking",
    thinking: "Thinking",
    effort: "Thinking",
    reasoning_effort: "Thinking",
    mode: "Mode",
    permissions: "Permissions",
    permission_mode: "Permissions",
    safety: "Permissions",
    fast: "Fast Mode",
    fast_mode: "Fast Mode",
    speed: "Speed",
    approval: "Approval Policy",
    approval_policy: "Approval Policy",
    sandbox: "Sandbox",
    sandbox_mode: "Sandbox",
    service_tier: "Service Tier",
};

function optionLabel(option: AcpConfigOption): string {
    const id = option.id.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
    return optionLabels[option.category] ?? optionLabels[id] ?? option.name;
}

function renderChoices(option: AcpConfigOption) {
    const options = option.options;
    return (options ?? []).map((opt) => {
        if ("group" in opt) {
            return (
                <optgroup key={opt.group} label={opt.name}>
                    {opt.options.map((o) => (
                        <option key={o.value} value={o.value} title={o.description}>
                            {o.name}
                        </option>
                    ))}
                </optgroup>
            );
        }
        return (
            <option key={opt.value} value={opt.value} title={opt.description}>
                {opt.name}
            </option>
        );
    });
}

function Chevron({ className }: { className?: string }) {
    return <i className={cn("fa-solid fa-chevron-down text-[8px] text-muted pointer-events-none shrink-0", className)} />;
}

function OptionChip({ label, title, children }: { label: string; title?: string; children: ReactNode }) {
    return (
        <div className={ChipClass} title={title}>
            <span className={ChipLabelClass}>{label}</span>
            {children}
        </div>
    );
}

type SelectChipProps = {
    label: string;
    value: string;
    title?: string;
    onChange: (value: string) => void;
    children: ReactNode;
};

function SelectChip({ label, value, title, onChange, children }: SelectChipProps) {
    return (
        <OptionChip label={label} title={title}>
            <span className="relative flex items-center min-w-0">
                <select
                    aria-label={label}
                    className={ChipSelectClass}
                    value={value}
                    onChange={(e) => onChange(e.target.value)}
                >
                    {children}
                </select>
                <Chevron className="absolute right-0 top-1/2 -translate-y-1/2" />
            </span>
        </OptionChip>
    );
}

function LabeledOption({ option }: { option: AcpConfigOption }) {
    const t = useOptionText();
    const model = AgentModel.getInstance();
    if (option.type === "boolean") {
        return (
            <label className={cn(ChipClass, "cursor-pointer")} title={option.description}>
                <input
                    type="checkbox"
                    className="cursor-pointer"
                    checked={option.currentValue === true}
                    onChange={(e) => model.setConfigOption(option.id, e.target.checked)}
                />
                <span className={ChipLabelClass}>{t(optionLabel(option))}</span>
            </label>
        );
    }
    return (
        <SelectChip
            label={t(optionLabel(option))}
            title={option.description}
            value={String(option.currentValue)}
            onChange={(value) => model.setConfigOption(option.id, value)}
        >
            {renderChoices(option)}
        </SelectChip>
    );
}

type ChoiceColumnProps = { option: AcpConfigOption; value: string; onPick: (value: string) => void };

function ChoiceColumn({ option, value, onPick }: ChoiceColumnProps) {
    const t = useOptionText();
    return (
        <div className="flex-1 min-w-0 flex flex-col">
            <div className="px-3 py-2 text-[10px] uppercase tracking-wider text-muted border-b border-zinc-800 shrink-0">
                {t(optionLabel(option))}
            </div>
            <div className="flex-1 min-h-0 overflow-y-auto p-1">
                {optionChoices(option).map((choice) => {
                    const selected = choice.value === value;
                    return (
                        <div
                            key={choice.value}
                            title={choice.description}
                            className={cn(
                                "flex items-center gap-2 px-2 py-1.5 rounded-md text-[12px] cursor-pointer transition-colors",
                                selected ? "bg-accent/15 text-primary" : "text-secondary hover:bg-zinc-800 hover:text-primary"
                            )}
                            onClick={() => onPick(choice.value)}
                        >
                            <i className={cn("fa-solid fa-check text-[10px] w-3 text-accent", !selected && "invisible")} />
                            <span className="truncate">{choice.name}</span>
                        </div>
                    );
                })}
            </div>
        </div>
    );
}

type ModelPanelProps = { modelOption: AcpConfigOption; thinkingOption: AcpConfigOption; onClose: () => void };

// Left column: model. Right column: thinking level. Nothing changes until Confirm.
function ModelPanel({ modelOption, thinkingOption, onClose }: ModelPanelProps) {
    const [modelValue, setModelValue] = useState(modelOption ? String(modelOption.currentValue) : null);
    const [thinkingValue, setThinkingValue] = useState(thinkingOption ? String(thinkingOption.currentValue) : null);
    const modelChanged = modelOption != null && modelValue !== modelOption.currentValue;
    const confirm = () => {
        onClose();
        AgentModel.getInstance().applyModelSelection(modelValue, thinkingValue);
    };
    return (
        <>
            <div className="fixed inset-0 z-20" onClick={onClose} />
            <div className="absolute bottom-full left-0 mb-1.5 z-30 w-[380px] max-w-[90vw] flex flex-col overflow-hidden rounded-lg border border-zinc-700 bg-zinc-900/95 shadow-2xl backdrop-blur-md">
                <div className="flex h-56 divide-x divide-zinc-800">
                    {modelOption && <ChoiceColumn option={modelOption} value={modelValue} onPick={setModelValue} />}
                    {thinkingOption && (
                        <ChoiceColumn option={thinkingOption} value={thinkingValue} onPick={setThinkingValue} />
                    )}
                </div>
                <div className="flex items-center gap-2 px-3 py-2 border-t border-zinc-800 bg-zinc-900">
                    <span className="flex-1 min-w-0 truncate text-[11px] text-muted">
                        {modelChanged && thinkingOption ? "Thinking levels shown apply to the current model." : ""}
                    </span>
                    <button
                        type="button"
                        className="px-2.5 py-1 rounded text-[12px] text-secondary bg-zinc-800 hover:bg-zinc-700 hover:text-primary transition-colors cursor-pointer border-0"
                        onClick={onClose}
                    >
                        Cancel
                    </button>
                    <button
                        type="button"
                        className="px-3 py-1 rounded text-[12px] bg-accent/80 text-primary hover:bg-accent transition-colors cursor-pointer border-0"
                        onClick={confirm}
                    >
                        Confirm
                    </button>
                </div>
            </div>
        </>
    );
}

type ModelButtonProps = { modelOption: AcpConfigOption; thinkingOption: AcpConfigOption };

function ModelButton({ modelOption, thinkingOption }: ModelButtonProps) {
    const t = useOptionText();
    const [open, setOpen] = useState(false);
    const present = [modelOption, thinkingOption].filter(Boolean);
    return (
        <div className="relative min-w-0 max-w-full">
            <button
                type="button"
                className={cn(ChipClass, "cursor-pointer hover:bg-zinc-800/80", open && "border-accent")}
                onClick={() => setOpen(!open)}
            >
                <span className={ChipLabelClass}>{present.map((option) => t(optionLabel(option))).join(" · ")}</span>
                <span className="truncate max-w-[220px] text-primary">{present.map(optionValueName).join(" · ")}</span>
                <Chevron />
            </button>
            {open && (
                <ModelPanel modelOption={modelOption} thinkingOption={thinkingOption} onClose={() => setOpen(false)} />
            )}
        </div>
    );
}

function ContextUsage({ usage }: { usage: AcpUsage }) {
    const t = useOptionText();
    const pct = usagePercent(usage);
    if (pct == null) {
        return null;
    }
    const high = pct >= UsageWarnPercent;
    return (
        <OptionChip label={t("Context")} title={t("Context window usage")}>
            <span className={cn(MeterTrackClass, "w-14")}>
                <span
                    className={cn("block h-full rounded-full transition-all", high ? "bg-yellow-400" : "bg-accent")}
                    style={{ width: `${pct}%` }}
                />
            </span>
            <span className={cn("tabular-nums", high ? "text-yellow-300" : "text-secondary")}>
                {formatUsage(usage)}
                {usage.cost != null && ` · ${usage.cost.amount.toFixed(2)} ${usage.cost.currency}`}
            </span>
        </OptionChip>
    );
}

function formatRateDuration(minutes: number, fallback: string) {
    if (!(minutes > 0)) {
        return fallback;
    }
    if (minutes % 1440 === 0) {
        return `${minutes / 1440}d`;
    }
    if (minutes % 60 === 0) {
        return `${minutes / 60}h`;
    }
    return `${minutes}m`;
}

function RateWindowChip({
    window,
    fallback,
    tone,
}: {
    window: AgentRateWindow;
    fallback: string;
    tone: "yellow" | "blue";
}) {
    const label = formatRateDuration(window.windowDurationMins, fallback);
    const used = Math.min(100, Math.max(0, window.usedPercent));
    const remaining = 100 - used;
    const summary = `${remaining}% left`;
    const reset = window.resetsAt ? new Date(window.resetsAt * 1000).toLocaleString() : null;
    const usage = `${used}% used · ${summary}`;
    const description = reset ? `${usage} · Resets ${reset}` : usage;
    return (
        <div className={ChipClass} title={`${label} · ${description}`}>
            <span className="font-medium text-secondary">{label}</span>
            <div
                className={cn(MeterTrackClass, "w-12")}
                role="meter"
                aria-label={`${label} quota used`}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={used}
                aria-valuetext={description}
            >
                <div
                    className={cn("h-full rounded-full", tone === "yellow" ? "bg-yellow-400" : "bg-sky-400")}
                    style={{ width: `${used}%` }}
                />
            </div>
            <span className={cn("tabular-nums", tone === "yellow" ? "text-yellow-300" : "text-sky-300")}>{summary}</span>
        </div>
    );
}

function AgentLimits({
    limits,
    status,
    onRetry,
    agentName,
}: {
    limits: AgentRateLimits | null;
    status: AgentConnState["status"];
    onRetry: () => void;
    agentName: string;
}) {
    const t = useOptionText();
    const credits = limits?.credits;
    const balance = credits?.unlimited ? "Unlimited credits" : credits?.balance != null ? `${credits.balance} credits` : null;
    const hasLimits = limits?.primary != null || limits?.secondary != null || limits?.additional?.length > 0 || balance != null;
    const waiting = status === "disconnected" ? `Connect ${agentName} to view` : "Loading…";
    const unavailable = limits != null && !hasLimits;
    return (
        <div
            className="flex min-w-0 max-w-full flex-wrap items-center gap-1.5"
            title={unavailable ? `${agentName} did not return account limits` : undefined}
        >
            <span className={ChipLabelClass}>{t("Limits")}</span>
            {hasLimits ? (
                <>
                    {limits?.primary && <RateWindowChip window={limits.primary} fallback="Primary" tone="yellow" />}
                    {limits?.secondary && <RateWindowChip window={limits.secondary} fallback="Secondary" tone="blue" />}
                    {limits?.additional?.map((window, index) => (
                        <RateWindowChip key={index} window={window} fallback={window.label} tone="blue" />
                    ))}
                    {balance && <span className="text-[12px] text-secondary whitespace-nowrap">{balance}</span>}
                </>
            ) : unavailable ? (
                <button
                    type="button"
                    className={cn(ChipClass, "cursor-pointer text-muted hover:text-primary")}
                    onClick={onRetry}
                    title={`Retry reading ${agentName} limits`}
                >
                    Unavailable · Retry
                </button>
            ) : (
                <span className="text-[12px] text-muted">{waiting}</span>
            )}
        </div>
    );
}

export const AgentOptions = memo(() => {
    const model = AgentModel.getInstance();
    const session = useAtomValue(model.sessionAtom);
    const agent = useAtomValue(model.activeAgentAtom);
    const limits = useAtomValue(model.rateLimitsAtom);
    const status = useAtomValue(model.connAtom).status;
    const { modes, usage } = session;
    const { modelOption, thinkingOption, others } = splitConfigOptions(session);
    const t = useOptionText();
    const modeLabel = agent?.type === "claude" ? "Permissions" : "Mode";
    return (
        <div className="flex items-center flex-wrap gap-1.5 min-w-0 flex-1">
            {shouldShowModes(session) && (
                <SelectChip label={t(modeLabel)} value={modes.currentModeId} onChange={(value) => model.setMode(value)}>
                    {modes.availableModes.map((mode) => (
                        <option key={mode.id} value={mode.id} title={mode.description}>
                            {mode.name}
                        </option>
                    ))}
                </SelectChip>
            )}
            {(modelOption || thinkingOption) && (
                <ModelButton modelOption={modelOption} thinkingOption={thinkingOption} />
            )}
            {others.map((option) => (
                <LabeledOption key={option.id} option={option} />
            ))}
            <ContextUsage usage={usage} />
            {(agent?.type === "codex" || agent?.type === "claude") && (
                <AgentLimits
                    limits={limits}
                    status={status}
                    agentName={agent.type === "codex" ? "Codex" : "Claude Code"}
                    onRetry={() => void model.refreshAgentRateLimits()}
                />
            )}
        </div>
    );
});
AgentOptions.displayName = "AgentOptions";
