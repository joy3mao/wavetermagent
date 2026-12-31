// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 读取 Wave 的原生接口和标签页设置。
// [OUTPUT]: 声明 Web 视图所需的环境接口。
// [POS]: 隔离 Web 视图对会话准备、存储清理和区块 RPC 的依赖。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import type { MetaKeyAtomFnType, SettingsKeyAtomFnType, WaveEnv, WaveEnvSubset } from "@/app/waveenv/waveenv";

export type WebViewEnv = WaveEnvSubset<{
    electron: {
        openExternal: WaveEnv["electron"]["openExternal"];
        getWebviewPreload: WaveEnv["electron"]["getWebviewPreload"];
        prepareBrowserSession: WaveEnv["electron"]["prepareBrowserSession"];
        setBrowserDevToolsOpen: WaveEnv["electron"]["setBrowserDevToolsOpen"];
        setBrowserDevToolsBounds: WaveEnv["electron"]["setBrowserDevToolsBounds"];
        onBrowserDevToolsChanged: WaveEnv["electron"]["onBrowserDevToolsChanged"];
        clearWebviewStorage: WaveEnv["electron"]["clearWebviewStorage"];
        getConfigDir: WaveEnv["electron"]["getConfigDir"];
        setWebviewFocus: WaveEnv["electron"]["setWebviewFocus"];
    };
    rpc: {
        FetchSuggestionsCommand: WaveEnv["rpc"]["FetchSuggestionsCommand"];
        SetMetaCommand: WaveEnv["rpc"]["SetMetaCommand"];
    };
    atoms: Pick<WaveEnv["atoms"], "workspaceId">;
    wos: WaveEnv["wos"];
    createBlock: WaveEnv["createBlock"];
    getSettingsKeyAtom: SettingsKeyAtomFnType<"app:uilanguage" | "web:defaulturl" | "web:defaultsearch">;
    getBlockMetaKeyAtom: MetaKeyAtomFnType<
        "web:hidenav" | "web:useragenttype" | "web:zoom" | "web:partition"
    >;
}>;
