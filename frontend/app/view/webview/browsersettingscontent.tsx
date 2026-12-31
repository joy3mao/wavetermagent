// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 读取全局浏览器默认配置或 Wave 标签页的独立配置。
// [OUTPUT]: 编辑代理和 CDP，并在浏览器区块内编辑 HTTP 头。
// [POS]: 浏览器区块与全局设置共享紧凑表单控件。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import { type UiText } from "@/util/ui-language";
import { cn, fireAndForget } from "@/util/util";
import type { BrowserSettings } from "@/util/webpartition";
import { memo, type ReactNode, useState } from "react";

const ProxyModes = [
    { value: "system", label: "System" },
    { value: "direct", label: "Direct (no proxy)" },
    { value: "fixed", label: "Fixed proxy server" },
    { value: "pac", label: "PAC script" },
];
const InputClassName = "min-w-0 w-full max-w-md rounded border border-border bg-panel px-2 py-1 text-xs focus:border-accent focus:outline-none";

interface TextSettingProps {
    value: string;
    placeholder: string;
    onCommit: (value: string) => void;
}

export const TextSetting = memo(({ value, placeholder, onCommit }: TextSettingProps) => {
    const [draft, setDraft] = useState<string>(null);
    return (
        <input
            type="text"
            className={InputClassName}
            value={draft ?? value ?? ""}
            placeholder={placeholder}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => {
                if (draft == null) return;
                setDraft(null);
                if (draft.trim() !== (value ?? "")) {
                    onCommit(draft.trim());
                }
            }}
            onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) {
                    e.currentTarget.blur();
                }
            }}
        />
    );
});
TextSetting.displayName = "TextSetting";

function HeaderEditor({ title, headers, save, t }: {
    title: string;
    t: UiText;
    headers?: Record<string, string>;
    save: (values: Record<string, string>) => Promise<boolean>;
}) {
    const [draft, setDraft] = useState<[string, string][] | null>(null);
    const [saving, setSaving] = useState(false);
    const rows = draft ?? Object.entries(headers ?? {});
    const names = rows.map(([name]) => name.trim().toLowerCase());
    const invalid = rows.some(([name, value]) => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name.trim()) ||
        /[^\t\x20-\x7e\x80-\xff]/.test(value)) || new Set(names).size !== rows.length;
    return (
        <fieldset disabled={saving} className="flex flex-col gap-2">
            <legend className="text-sm font-semibold">{title}</legend>
            {rows.map(([name, value], i) => (
                <div key={i} className="flex items-center gap-1.5">
                    <input className={InputClassName} aria-label="Header name" placeholder={t("Name")} value={name}
                        onChange={e => setDraft(rows.map((row, j) => i === j ? [e.target.value, value] : row))} />
                    <input className={InputClassName} aria-label="Header value" placeholder={t("Value")} value={value}
                        onChange={e => setDraft(rows.map((row, j) => i === j ? [name, e.target.value] : row))} />
                    <button onClick={() => setDraft(rows.filter((_, j) => i !== j))}>{t("Remove")}</button>
                </div>
            ))}
            <div className="flex gap-3">
                <button onClick={() => setDraft([...rows, ["", ""]])}>{t("Add header")}</button>
                {draft && <button disabled={invalid} onClick={async () => {
                    setSaving(true);
                    try {
                        if (await save(Object.fromEntries(rows.map(([name, value]) => [name.trim(), value])))) setDraft(null);
                    } finally {
                        setSaving(false);
                    }
                }}>{t("Save")}</button>}
            </div>
            {invalid && <div className="text-secondary">{t("Enter a unique HTTP header name and a valid single-line value.")}</div>}
        </fieldset>
    );
}

interface BrowserSettingsContentProps {
    settings: BrowserSettings;
    t: UiText;
    sessionName?: string;
    error?: string;
    onClose?: () => void;
    globalDefaults?: boolean;
    children?: ReactNode;
    save: (key: keyof BrowserSettings, value: BrowserSettings[keyof BrowserSettings] | null) => Promise<boolean>;
}

export const BrowserSettingsContent = memo(({ settings, t, sessionName, error, onClose, globalDefaults = false, children, save }: BrowserSettingsContentProps) => {
    const proxyMode = settings?.["web:proxymode"] || "system";
    const cdpEnabled = settings?.["web:cdpenabled"] ?? false;
    const cdpPort = settings?.["web:cdpport"] ?? 9222;
    const [cdpPortError, setCdpPortError] = useState("");

    const saveValue = (key: keyof BrowserSettings, value: BrowserSettings[keyof BrowserSettings] | null) => {
        fireAndForget(async () => { await save(key, value); });
    };

    return (
        <div className="flex h-full flex-col gap-4 overflow-y-auto px-3 py-2 text-xs [&>*]:shrink-0">
            {!globalDefaults && (
                <div className="flex items-center justify-between gap-2">
                    <h2 className="text-sm font-semibold">{t("Browser Settings")}</h2>
                    <button type="button" onClick={onClose}>{t("Close")}</button>
                </div>
            )}
            {error && <p role="alert" className="text-red-400">{t(error)}</p>}
            {children}
            {globalDefaults && (
                <p className="text-secondary">
                    {t("Wave copies CDP and proxy defaults to the first tab of an empty workspace. Existing tabs keep their own settings. Additional tabs start with CDP off and the system proxy.")}
                </p>
            )}

            <section className="flex flex-col gap-1.5">
                <h2 className="text-sm font-semibold">{t("CDP Debugging")}</h2>
                <label className="flex items-center gap-2">
                    <input
                        type="checkbox"
                        checked={cdpEnabled}
                        onChange={(e) => saveValue("web:cdpenabled", e.target.checked)}
                    />
                    {t("Enable CDP")}
                </label>
                <label className="flex flex-col gap-0.5 text-secondary">
                    {t("CDP debug port")}
                    <TextSetting
                        value={String(cdpPort)}
                        placeholder="9222"
                        onCommit={(value) => {
                            const port = Number(value);
                            if (value !== "" && (!/^\d+$/.test(value) || port < 1024 || port > 65535)) {
                                setCdpPortError("Enter a port between 1024 and 65535.");
                                return;
                            }
                            setCdpPortError("");
                            saveValue("web:cdpport", value === "" ? null : port);
                        }}
                    />
                </label>
                {cdpPortError && (
                    <p role="alert" className="text-red-400">
                        {t(cdpPortError)}
                    </p>
                )}
                {cdpEnabled && sessionName && (
                    <code className="select-all break-all text-xs text-secondary">
                        playwright-cli -s={sessionName} attach --cdp=http://127.0.0.1:{cdpPort}
                    </code>
                )}
            </section>

            <section className="flex flex-col gap-1.5">
                <h2 className="text-sm font-semibold">{t("Proxy")}</h2>
                <label className="flex flex-col gap-0.5">
                    <span className="text-secondary">{t("Mode")}</span>
                    <select
                        className={cn(InputClassName, "cursor-pointer")}
                        value={proxyMode}
                        onChange={(e) => saveValue("web:proxymode", e.target.value)}
                    >
                        {ProxyModes.map((mode) => (
                            <option key={mode.value} value={mode.value}>
                                {t(mode.label)}
                            </option>
                        ))}
                    </select>
                </label>
                {proxyMode === "fixed" && (
                    <>
                        <label className="flex flex-col gap-0.5">
                            <span className="text-secondary">{t("Proxy server")}</span>
                            <TextSetting
                                value={settings?.["web:proxyserver"]}
                                placeholder="http://127.0.0.1:7890 or socks5://127.0.0.1:1080"
                                onCommit={(v) => saveValue("web:proxyserver", v || null)}
                            />
                        </label>
                        <label className="flex flex-col gap-0.5">
                            <span className="text-secondary">{t("Bypass hosts")}</span>
                            <TextSetting
                                value={settings?.["web:proxybypass"]}
                                placeholder="*.example.com,10.0.0.0/8"
                                onCommit={(v) => saveValue("web:proxybypass", v || null)}
                            />
                            <span className="text-muted-foreground">
                                {t("Comma-separated. Localhost is always bypassed.")}
                            </span>
                        </label>
                    </>
                )}
                {proxyMode === "pac" && (
                    <label className="flex flex-col gap-0.5">
                        <span className="text-secondary">{t("PAC script URL or local file path")}</span>
                        <TextSetting
                            value={settings?.["web:proxypacurl"]}
                            placeholder="https://example.com/proxy.pac or /path/to/proxy.pac"
                            onCommit={(v) => saveValue("web:proxypacurl", v || null)}
                        />
                        <span className="text-muted-foreground">
                            {t("Local paths must be absolute (or start with ~/).")}
                        </span>
                    </label>
                )}
            </section>
            {!globalDefaults && (
                <>
                    <HeaderEditor t={t} title={t("Request headers")} headers={settings?.["web:requestheaders"]}
                        save={values => save("web:requestheaders", values)} />
                    <HeaderEditor t={t} title={t("Response headers")} headers={settings?.["web:responseheaders"]}
                        save={values => save("web:responseheaders", values)} />
                </>
            )}
        </div>
    );
});
BrowserSettingsContent.displayName = "BrowserSettingsContent";
