// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 读取 Wave 全局配置快照和设置保存 RPC。
// [OUTPUT]: 编辑默认主页、搜索模板、链接打开方式、CDP 和代理。
// [POS]: 设置页通过共享浏览器表单编辑 settings.json。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import type { WaveConfigViewModel } from "@/app/view/waveconfig/waveconfig-model";
import { BrowserSettingsContent, TextSetting } from "@/app/view/webview/browsersettingscontent";
import { uiText } from "@/util/ui-language";
import { useAtomValue } from "jotai";
import { useState } from "react";

export function BrowserDefaultsContent({ model }: { model: WaveConfigViewModel }) {
    const settings = useAtomValue(model.env.atoms.fullConfigAtom)?.settings;
    const t = uiText(settings?.["app:uilanguage"]);
    const [searchError, setSearchError] = useState(false);
    return (
        <BrowserSettingsContent
            settings={settings}
            t={t}
            globalDefaults
            save={(key, value) => model.saveBaseConfigValue(key, value)}
        >
            <section className="flex flex-col gap-1.5">
                <h2 className="text-sm font-semibold">{t("Navigation")}</h2>
                <label className="flex flex-col gap-0.5 text-secondary">
                    {t("Default homepage")}
                    <TextSetting value={settings?.["web:defaulturl"]} placeholder="about:blank"
                        onCommit={(url) => void model.saveBaseConfigValue("web:defaulturl", url || null)} />
                </label>
                <label className="flex flex-col gap-0.5 text-secondary">
                    {t("Default search URL")}
                    <TextSetting value={settings?.["web:defaultsearch"]}
                        placeholder="https://www.google.com/search?q={query}"
                        onCommit={(url) => {
                            const valid = !url || (url.includes("{query}") && /^https?:\/\//i.test(url) &&
                                URL.canParse(url.replace("{query}", "search")));
                            setSearchError(!valid);
                            if (valid) void model.saveBaseConfigValue("web:defaultsearch", url || null);
                        }} />
                </label>
                {searchError && (
                    <p role="alert" className="text-red-400">{t("Enter an HTTP(S) URL containing {query}.")}</p>
                )}
                <label className="flex items-center gap-2">
                    <input type="checkbox" checked={settings?.["web:openlinksinternally"] ?? true}
                        onChange={(event) => void model.saveBaseConfigValue("web:openlinksinternally", event.target.checked)} />
                    {t("Open Wave links in the built-in browser")}
                </label>
            </section>
        </BrowserSettingsContent>
    );
}
