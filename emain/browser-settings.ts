// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 接收启动配置与后端 config 事件。
// [OUTPUT]: 把 HTTP 请求头、响应头、代理和 CDP 变更应用于运行中的 Web 区块。
// [POS]: 串行应用配置。端口切换成功后释放旧监听器。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import { waveEventSubscribeSingle } from "@/app/store/wps";
import { app, dialog } from "electron";
import { startWebCdpBridge } from "./webcdp";
import { getWaveWebSession, getWebProxyConfig } from "./webproxy";

function headerOverrides<T>(headers: Record<string, T>, overrides: Record<string, string>, encode: (v: string) => T) {
    const result = new Map(Object.entries(headers ?? {}));
    for (const [name, value] of Object.entries(overrides ?? {})) {
        if (typeof value !== "string" || !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[^\t\x20-\x7e\x80-\xff]/.test(value)) continue;
        for (const key of result.keys()) {
            if (key.toLowerCase() === name.toLowerCase()) result.delete(key);
        }
        result.set(name, encode(value));
    }
    return Object.fromEntries(result);
}

export async function initBrowserSettings(initial: SettingsType) {
    const webSession = getWaveWebSession();
    let headers = initial;
    const filter = { urls: ["http://*/*", "https://*/*"] };
    webSession.webRequest.onBeforeSendHeaders(filter, (details, done) => {
        done({ requestHeaders: headerOverrides(details.requestHeaders, headers?.["web:requestheaders"], v => v) });
    });
    webSession.webRequest.onHeadersReceived(filter, (details, done) => {
        done({ responseHeaders: headerOverrides(details.responseHeaders, headers?.["web:responseheaders"], v => [v]) });
    });
    let queue = Promise.resolve();
    let appliedProxy: string;
    let requestedPort: number | null | undefined;
    let activePort: number | null = null;
    let stopCdp: (() => Promise<void>) | undefined;
    let quitting = false;

    async function applyProxy(settings: SettingsType) {
        const proxy = getWebProxyConfig(settings);
        const key = JSON.stringify(proxy);
        if (key === appliedProxy) return;
        await webSession.setProxy(proxy);
        if (appliedProxy != null) await webSession.closeAllConnections();
        appliedProxy = key;
    }

    async function applyCdp(settings: SettingsType) {
        const port = settings?.["web:cdpenabled"] ? (settings["web:cdpport"] ?? 9222) : null;
        if (port === requestedPort) return;
        requestedPort = port;
        if (port === activePort) return;

        try {
            if (port != null && (!Number.isInteger(port) || port < 1024 || port > 65535)) {
                throw new Error("The CDP port must be between 1024 and 65535.");
            }
            const nextStop = port == null ? undefined : await startWebCdpBridge(port, webSession);
            const previousStop = stopCdp;
            stopCdp = nextStop;
            activePort = port;
            await previousStop?.();
            if (port != null) console.log(`Browser CDP available on http://127.0.0.1:${port}`);
        } catch (error) {
            console.log("Browser CDP failed to start", error);
            if (!quitting) {
                void dialog.showMessageBox({
                    type: "error",
                    title: "Browser CDP could not start",
                    message: `Wave could not start CDP on port ${port}.`,
                    detail:
                        error.code === "EADDRINUSE"
                            ? "The port is already in use. Choose another port in Browser settings."
                            : error.message,
                });
            }
        }
    }

    const submit = (settings: SettingsType) => {
        headers = settings;
        queue = queue.then(async () => {
            if (quitting) return;
            await Promise.all([
                applyProxy(settings).catch((error) => console.log("error setting Browser proxy", error)),
                applyCdp(settings),
            ]);
        });
        return queue;
    };

    const unsubscribe = waveEventSubscribeSingle({
        eventType: "config",
        handler: (event) => {
            const settings = event?.data?.fullconfig?.settings;
            if (settings != null) void submit(settings);
        },
    });
    app.once("will-quit", () => {
        quitting = true;
        unsubscribe();
        void queue.then(() => stopCdp?.());
    });
    await submit(initial);
}
