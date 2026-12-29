// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 依赖 WaveConfigViewModel 的 fileContentAtom（agents.json 的原文）与 markAsEdited；依赖 fullConfigAtom 读取内置 agent
 * [OUTPUT]: 导出 AgentsVisualContent 组件
 * [POS]: waveconfig 中 agents.json 的可视化编辑器。只改写 fileContentAtom 中的 JSON 文本，保存仍由 waveconfig 的统一保存流程完成；与 JSON 视图编辑同一份内容。每个 agent 有启用开关与 display:order 排序号（小的在前，同号按 ID），列表顺序与 agent 选择菜单一致。页面只展示 Custom 列表，不再预设/展示 Built-in 区块（内置 agent 的 ID 仍用于新建时避让冲突）
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import { uiText, type UiText } from "@/util/ui-language";
import { AgentIconColors, getAgentIconColor } from "@/app/agentpanel/agent-colors";
import { TabRpcClient } from "@/app/store/wshrpcutil";
import type { WaveConfigViewModel } from "@/app/view/waveconfig/waveconfig-model";
import { cn } from "@/util/util";
import { useAtom, useAtomValue } from "jotai";
import { memo, useEffect, useMemo, useState } from "react";

const AgentIdRegex = /^[a-zA-Z0-9_@.-]+$/;
const InputClassName =
    "shrink-0 box-border h-9 px-3 bg-zinc-800 border border-zinc-600 rounded focus:outline-none focus:border-accent w-full text-sm";
const LabelClassName = "text-[12px] leading-4 text-secondary";
const FieldClassName = "flex-1 min-w-0 flex flex-col gap-1";

type AgentsFile = Record<string, AcpAgentConfigType>;

function parseAgentsFile(content: string): AgentsFile {
    try {
        const parsed = JSON.parse(content);
        if (parsed != null && typeof parsed === "object" && !Array.isArray(parsed)) {
            return parsed;
        }
    } catch {
        // an unparsable file is shown as a parse error by the caller
    }
    return null;
}

// Same order as the agent selector: display:order ascending, equal orders fall back to ID.
function sortAgentIds(agents: AgentsFile): string[] {
    return Object.keys(agents).sort((left, right) => {
        const byOrder = (agents[left]?.["display:order"] ?? 0) - (agents[right]?.["display:order"] ?? 0);
        return byOrder !== 0 ? byOrder : left.localeCompare(right);
    });
}

export function formatEnv(env: { [key: string]: string }): string {
    return Object.entries(env ?? {})
        .map(([key, value]) => `${key}=${value}`)
        .join("\n");
}

// Lines without "=" or with an empty name are dropped; the value keeps any further "=" characters.
export function parseEnv(text: string): { [key: string]: string } {
    const env: { [key: string]: string } = {};
    for (const line of text.split("\n")) {
        const idx = line.indexOf("=");
        const key = idx > 0 ? line.slice(0, idx).trim() : "";
        if (key !== "") {
            env[key] = line.slice(idx + 1).trim();
        }
    }
    return env;
}

// Whether an agent is on. An explicit setting wins; otherwise the backend's verdict, which for
// Claude Code depends on the CLI being installed; before that verdict arrives, on.
export function effectiveEnabled(config: AcpAgentConfigType, status: AcpAgentStatus): boolean {
    return config?.enabled ?? status?.enabled ?? true;
}

function statusNote(config: AcpAgentConfigType, status: AcpAgentStatus): string {
    if (status == null || status.installed) {
        return null;
    }
    return config?.type === "claude" ? "The claude CLI is not installed on this machine" : "Executable not found";
}

type EnabledSwitchProps = { enabled: boolean; onToggle: () => void };

function EnabledSwitch({ enabled, onToggle }: EnabledSwitchProps) {
    return (
        <button
            type="button"
            title={enabled ? "Enabled: click to disable" : "Disabled: click to enable"}
            className={cn(
                "shrink-0 relative inline-flex h-5 w-9 items-center rounded-full transition-colors cursor-pointer border-0",
                enabled ? "bg-accent/80" : "bg-zinc-600"
            )}
            onClick={onToggle}
        >
            <span
                className={cn(
                    "inline-block h-3.5 w-3.5 rounded-full bg-white transition-transform",
                    enabled ? "translate-x-[18px]" : "translate-x-[3px]"
                )}
            />
        </button>
    );
}

interface AgentFormProps {
    t: UiText;
    agentId: string;
    config: AcpAgentConfigType;
    status: AcpAgentStatus;
    onChange: (config: AcpAgentConfigType) => void;
    onRename: (newId: string) => string;
    onDelete: () => void;
}

const AgentForm = memo(({ agentId, config, status, onChange, onRename, onDelete, t }: AgentFormProps) => {
    const [idDraft, setIdDraft] = useState<string>(null);
    const [idError, setIdError] = useState<string>(null);
    const [envDraft, setEnvDraft] = useState<string>(null);
    const isClaude = config.type === "claude";
    const isCodex = config.type === "codex";
    const connectionType = isClaude ? "claude" : isCodex ? "codex" : "acp";
    const enabled = effectiveEnabled(config, status);
    const iconColor = getAgentIconColor(config["display:iconcolor"]);
    const setField = (key: keyof AcpAgentConfigType, value: string) => {
        const next = { ...config, [key]: value };
        if (value === "" && key !== "cmd" && key !== "display:name") {
            delete next[key];
        }
        onChange(next);
    };
    const setOrder = (value: string) => {
        const next = { ...config };
        if (value.trim() === "") {
            delete next["display:order"];
        } else {
            next["display:order"] = Number(value);
        }
        onChange(next);
    };
    const commitEnv = () => {
        if (envDraft == null) {
            return;
        }
        const env = parseEnv(envDraft);
        const next = { ...config };
        if (Object.keys(env).length > 0) {
            next["cmd:env"] = env;
        } else {
            delete next["cmd:env"];
        }
        setEnvDraft(null);
        onChange(next);
    };
    const commitId = () => {
        if (idDraft == null || idDraft === agentId) {
            setIdDraft(null);
            setIdError(null);
            return;
        }
        const error = onRename(idDraft.trim());
        setIdError(error);
        if (error == null) {
            setIdDraft(null);
        }
    };
    return (
        <div className="shrink-0 flex flex-col gap-3 border border-zinc-700 rounded-lg p-4 bg-zinc-900/40 text-left">
            <div className="flex flex-col @md:flex-row gap-3">
                <div className={FieldClassName}>
                    <div className={LabelClassName}>ID</div>
                    <input
                        type="text"
                        className={cn(InputClassName, "font-mono", idError && "border-red-500")}
                        value={idDraft ?? agentId}
                        onChange={(e) => setIdDraft(e.target.value)}
                        onBlur={commitId}
                        onKeyDown={(e) => e.key === "Enter" && e.currentTarget.blur()}
                    />
                    {idError && <div className="text-[11px] text-red-400">{idError}</div>}
                </div>
                <div className="flex flex-1 min-w-0 gap-3">
                    <div className={FieldClassName}>
                        <div className={LabelClassName}>{t("Name")}</div>
                        <input
                            type="text"
                            className={InputClassName}
                            value={config["display:name"] ?? ""}
                            placeholder="Shown in the agent selector"
                            onChange={(e) => setField("display:name", e.target.value)}
                        />
                    </div>
                    <label className="flex w-28 shrink-0 flex-col gap-1">
                        <span className={LabelClassName}>{t("Icon color")}</span>
                        <span className="relative">
                            <span
                                aria-hidden="true"
                                className="pointer-events-none absolute top-1/2 left-2.5 size-2.5 -translate-y-1/2 rounded-full border border-current text-muted"
                                style={{
                                    color: iconColor,
                                    backgroundColor: iconColor,
                                }}
                            />
                            <select
                                className={cn(InputClassName, "cursor-pointer pl-7 pr-1")}
                                value={iconColor ? config["display:iconcolor"] : ""}
                                onChange={(e) => setField("display:iconcolor", e.target.value)}
                            >
                                <option value="">{t("Auto")}</option>
                                {Object.keys(AgentIconColors).map((color) => (
                                    <option key={color} value={color}>
                                        {color[0].toUpperCase() + color.slice(1)}
                                    </option>
                                ))}
                            </select>
                        </span>
                    </label>
                    <label className="flex w-20 shrink-0 flex-col gap-1" title="Lower numbers appear first in the agent selector">
                        <span className={LabelClassName}>{t("Order")}</span>
                        <input
                            type="number"
                            className={cn(InputClassName, "tabular-nums")}
                            value={config["display:order"] ?? ""}
                            placeholder="0"
                            onChange={(e) => setOrder(e.target.value)}
                        />
                    </label>
                </div>
            </div>
            <div className={FieldClassName}>
                <div className={LabelClassName}>{t("Connection")}</div>
                <select
                    className={cn(InputClassName, "cursor-pointer")}
                    value={connectionType}
                    onChange={(e) => setField("type", e.target.value === "acp" ? "" : e.target.value)}
                >
                    <option value="acp">ACP (Agent Client Protocol)</option>
                    <option value="claude">Claude Code CLI (native stream-json)</option>
                    <option value="codex">Codex CLI (app-server JSON-RPC)</option>
                </select>
            </div>
            <div className={FieldClassName}>
                <div className={LabelClassName}>{t("Executable path")}</div>
                <input
                    type="text"
                    className={cn(InputClassName, "font-mono")}
                    value={config.cmd ?? ""}
                    placeholder={
                        isClaude
                            ? "claude (leave empty to use the one on PATH)"
                            : isCodex
                              ? "codex (leave empty to use the one on PATH)"
                              : "/usr/local/bin/my-agent, or a command on PATH such as npx"
                    }
                    onChange={(e) => setField("cmd", e.target.value)}
                />
            </div>
            <div className={FieldClassName}>
                <div className={LabelClassName}>{t("Arguments (separated by spaces)")}</div>
                <input
                    type="text"
                    className={cn(InputClassName, "font-mono")}
                    value={config["cmd:args"] ?? ""}
                    placeholder="--acp --verbose"
                    onChange={(e) => setField("cmd:args", e.target.value)}
                />
            </div>
            <div className={FieldClassName}>
                <div className={LabelClassName}>{t("Environment variables (one KEY=VALUE per line)")}</div>
                <textarea
                    className={cn(InputClassName, "font-mono h-auto py-1.5 resize-y")}
                    rows={3}
                    value={envDraft ?? formatEnv(config["cmd:env"])}
                    placeholder={"HTTPS_PROXY=http://proxy.example:8080\nNO_PROXY=localhost,127.0.0.1"}
                    onChange={(e) => setEnvDraft(e.target.value)}
                    onBlur={commitEnv}
                />
            </div>
            <div className="flex items-center gap-2">
                <EnabledSwitch enabled={enabled} onToggle={() => onChange({ ...config, enabled: !enabled })} />
                <span className="text-[12px] text-secondary">{enabled ? "Enabled" : "Disabled"}</span>
                <span className="flex-1 min-w-0 truncate text-[11px] text-yellow-400">
                    {statusNote(config, status)}
                </span>
                <button
                    type="button"
                    className="px-2.5 py-1 rounded text-[12px] bg-zinc-700 text-primary hover:bg-red-600/70 transition-colors cursor-pointer border-0"
                    onClick={onDelete}
                >
                    <i className="fa-solid fa-trash mr-1.5" />
                    Remove
                </button>
            </div>
        </div>
    );
});
AgentForm.displayName = "AgentForm";

interface AgentsVisualContentProps {
    model: WaveConfigViewModel;
}

export const AgentsVisualContent = memo(({ model }: AgentsVisualContentProps) => {
    const [fileContent, setFileContent] = useAtom(model.fileContentAtom);
    const fullConfig = useAtomValue(model.env.atoms.fullConfigAtom);
    const t = uiText(fullConfig?.settings?.["app:uilanguage"]);
    const agents = useMemo(() => parseAgentsFile(fileContent), [fileContent]);
    const mergedAgents = fullConfig?.agents ?? {};
    const [statusMap, setStatusMap] = useState<{ [key: string]: AcpAgentStatus }>(null);

    // The status describes the saved config, so it is fetched again whenever that config changes.
    useEffect(() => {
        let stale = false;
        model.env.rpc
            .AcpAgentStatusCommand(TabRpcClient, { timeout: 20000 })
            .then((status) => !stale && setStatusMap(status))
            .catch(() => {});
        return () => {
            stale = true;
        };
    }, [fullConfig?.agents, model]);

    if (agents == null) {
        return (
            <div className="p-6 text-sm text-red-400">
                agents.json is not valid JSON. Switch to the JSON tab to fix it.
            </div>
        );
    }

    const writeAgents = (next: AgentsFile) => {
        setFileContent(JSON.stringify(next, null, 4));
        model.markAsEdited();
    };

    const renameAgent = (oldId: string, newId: string): string => {
        if (!AgentIdRegex.test(newId)) {
            return "Use letters, numbers, and _ @ . - only";
        }
        if (newId in agents) {
            return `"${newId}" already exists`;
        }
        const next: AgentsFile = {};
        for (const [id, config] of Object.entries(agents)) {
            next[id === oldId ? newId : id] = config;
        }
        writeAgents(next);
        return null;
    };

    const addAgent = () => {
        let seq = Object.keys(agents).length + 1;
        while (`custom-agent-${seq}` in agents || `custom-agent-${seq}` in mergedAgents) {
            seq++;
        }
        writeAgents({ ...agents, [`custom-agent-${seq}`]: { "display:name": "Custom Agent", cmd: "" } });
    };

    return (
        <div className="@container flex flex-col gap-4 p-6 h-full overflow-y-auto text-left [&>*]:shrink-0">
            <div>
                <div className="text-lg font-semibold text-primary">{t("ACP Agents")}</div>
                <div className="text-sm text-secondary mt-1">
                    {t("Agents that speak the Agent Client Protocol over stdio. Wave starts the executable with the arguments below and talks to it in the agent panel.")}
                </div>
            </div>
            <div className="flex flex-col gap-3 [&>*]:shrink-0">
                <div className="text-[12px] text-muted uppercase tracking-wide">{t("Custom")}</div>
                {sortAgentIds(agents).map((id) => (
                    <AgentForm
                        key={id}
                        t={t}
                        agentId={id}
                        config={agents[id] ?? ({} as AcpAgentConfigType)}
                        status={statusMap?.[id]}
                        onChange={(next) => writeAgents({ ...agents, [id]: next })}
                        onRename={(newId) => renameAgent(id, newId)}
                        onDelete={() => {
                            const { [id]: _removed, ...rest } = agents;
                            writeAgents(rest);
                        }}
                    />
                ))}
                <button
                    type="button"
                    className="self-start px-3 py-1.5 rounded text-sm bg-accent/80 text-primary hover:bg-accent transition-colors cursor-pointer border-0"
                    onClick={addAgent}
                >
                    <i className="fa-solid fa-plus mr-1.5" />
                    {t("Add Agent")}
                </button>
            </div>
        </div>
    );
});
AgentsVisualContent.displayName = "AgentsVisualContent";
