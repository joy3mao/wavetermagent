// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 接收所属 Wave 标签页、浏览器区块配置和 Electron 会话。
// [OUTPUT]: 应用代理、HTTP 头和 CDP，并清理已删除标签页的浏览器数据。
// [POS]: 浏览器会话以 Wave 标签页为单位。应用启动时移除已关闭标签页的目录。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import { waveEventSubscribeSingle } from "@/app/store/wps";
import { RpcApi } from "@/app/store/wshclientapi";
import { browserDirectory, browserDirectoryOwner, browserPartition, type BrowserSettings } from "@/util/webpartition";
import { app, session, webContents } from "electron";
import fs from "node:fs/promises";
import path from "node:path";
import { getGlobalIsQuitting } from "./emain-activity";
import { ElectronWshClient } from "./emain-wsh";
import { startWebCdpBridge } from "./webcdp";
import { getWebProxyConfig } from "./webproxy";

type BrowserProfile = ReturnType<typeof createProfile>;
const profiles = new Map<string, BrowserProfile>();
const sessionOwners = new Map<Electron.Session, string>();
const closedTabs = new Map<string, Promise<void>>();

export function browserSessionOwner(webSession: Electron.Session): string | undefined {
    return sessionOwners.get(webSession);
}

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

function createProfile(tabId: string) {
    const webSession = session.fromPartition(browserPartition(tabId));
    sessionOwners.set(webSession, tabId);
    let headers: BrowserSettings;
    let proxyKey: string;
    let cdpPort: number;
    let stopCdp: (() => Promise<void>) | undefined;
    let queue = Promise.resolve();
    const filter = { urls: ["http://*/*", "https://*/*"] };
    webSession.webRequest.onBeforeSendHeaders(filter, (details, done) => {
        done({ requestHeaders: headerOverrides(details.requestHeaders, headers?.["web:requestheaders"], (v) => v) });
    });
    webSession.webRequest.onHeadersReceived(filter, (details, done) => {
        done({ responseHeaders: headerOverrides(details.responseHeaders, headers?.["web:responseheaders"], (v) => [v]) });
    });

    function run<T>(operation: () => Promise<T>): Promise<T> {
        const result = queue.then(operation);
        queue = result.then(() => {}, () => {});
        return result;
    }

    const unsubscribe = waveEventSubscribeSingle({
        eventType: "waveobj:update",
        scope: "tab:" + tabId,
        handler: (event) => {
            if (!getGlobalIsQuitting() && event.data?.updatetype === "delete") {
                void closeTabBrowser(tabId).catch((error) => console.error("Could not clear closed browser", error));
            }
        },
    });

    return {
        webSession,
        apply: (settings: BrowserSettings) => run(async () => {
            if (closedTabs.has(tabId)) throw new Error("The Wave tab is closed.");
            headers = settings;
            const proxy = getWebProxyConfig(settings);
            const key = JSON.stringify(proxy);
            if (key !== proxyKey) {
                await webSession.setProxy(proxy);
                if (proxyKey != null) await webSession.closeAllConnections();
                proxyKey = key;
            }
            const port = settings["web:cdpenabled"] ? settings["web:cdpport"] ?? 9222 : undefined;
            if (port === cdpPort) return;
            if (port != null && (!Number.isInteger(port) || port < 1024 || port > 65535)) {
                return "Enter a port between 1024 and 65535.";
            }
            try {
                const nextStop = port == null ? undefined : await startWebCdpBridge(port, webSession, tabId);
                const previousStop = stopCdp;
                stopCdp = nextStop;
                cdpPort = port;
                await previousStop?.();
            } catch (error) {
                console.error("Browser CDP could not start", { port, error });
                return error?.code === "EADDRINUSE" ? "The CDP port is already in use." : "Browser CDP could not start.";
            }
        }),
        clear: () => run(async () => {
            unsubscribe();
            await stopCdp?.();
            await webSession.closeAllConnections();
            await Promise.all([webSession.clearData(), webSession.clearCache(), webSession.clearAuthCache()]);
            webSession.flushStorageData();
            await webSession.cookies.flushStore();
        }),
    };
}

export async function prepareBrowserSession(tabId: string, blockId: string): Promise<string | undefined> {
    if (!tabId || closedTabs.has(tabId)) throw new Error("The Wave tab is closed.");
    const tab = await RpcApi.GetTabCommand(ElectronWshClient, tabId);
    if (!tab?.blockids?.includes(blockId) || closedTabs.has(tabId)) throw new Error("The browser is closed.");
    const meta = await RpcApi.GetMetaCommand(ElectronWshClient, { oref: "block:" + blockId });
    if (meta?.view !== "web" || closedTabs.has(tabId)) throw new Error("The browser is closed.");
    let profile = profiles.get(tabId);
    if (!profile) {
        profile = createProfile(tabId);
        profiles.set(tabId, profile);
    }
    return profile.apply((tab.meta ?? {}) as BrowserSettings);
}

function profileDirectoryRoot(): string {
    return path.join(app.getPath("sessionData"), "Partitions");
}

async function removeBrowserDirectory(directory: string) {
    await fs.rm(path.join(profileDirectoryRoot(), directory), { recursive: true, force: true });
}

export function closeTabBrowser(tabId: string): Promise<void> {
    const existing = closedTabs.get(tabId);
    if (existing) return existing;
    const directory = browserDirectory(tabId);
    if (browserDirectoryOwner(directory) !== tabId) return Promise.resolve();

    const cleanup = Promise.resolve().then(async () => {
        const profile = profiles.get(tabId);
        if (!profile) {
            await removeBrowserDirectory(directory);
            return;
        }
        for (const contents of webContents.getAllWebContents()) {
            if (!contents.isDestroyed() && contents.session === profile.webSession) {
                contents.close({ waitForBeforeUnload: false });
            }
        }
        await profile.clear();
        // Chromium 持有持久会话目录直到进程退出，目录在下次启动时移除。
        profiles.delete(tabId);
        sessionOwners.delete(profile.webSession);
    });
    closedTabs.set(tabId, cleanup);
    return cleanup;
}

export async function removeClosedBrowserDirectories() {
    const directories = await fs.readdir(profileDirectoryRoot(), { withFileTypes: true }).catch((error) => {
        if (error.code === "ENOENT") return [];
        throw error;
    });
    await Promise.all(directories.map(async (entry) => {
        const tabId = entry.isDirectory() && browserDirectoryOwner(entry.name);
        if (!tabId) return;
        try {
            const tab = await RpcApi.GetTabCommand(ElectronWshClient, tabId);
            if (tab == null) await removeBrowserDirectory(entry.name);
        } catch (error) {
            console.error("Could not remove the closed tab's browser directory", error);
        }
    }));
}
