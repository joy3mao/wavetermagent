// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 接收 CDP 标签操作及专用会话的 WebContents。
// [OUTPUT]: 提供浏览器标签操作及所属窗口的尺寸。
// [POS]: 用实际挂载的 WebView 对应 CDP 目标。只操作内置浏览器。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import { RpcApi } from "@/app/store/wshclientapi";
import { webContents } from "electron";
import { setTimeout } from "node:timers/promises";
import { v7 as uuidv7 } from "uuid";
import { getWaveTabView, getWaveTabViewByWebContentsId } from "./emain-tabview";
import { getWaveWindowByWebContentsId } from "./emain-window";
import { ElectronWshClient } from "./emain-wsh";

type BrowserTab = { blockId: string; key: string };

async function findBrowserTab(contents: Electron.WebContents): Promise<BrowserTab> {
    const host = contents.hostWebContents;
    if (!host || host.isDestroyed()) throw new Error("The Wave tab is closed.");
    const tab = await host.executeJavaScript(`(() => {
        for (const guest of document.querySelectorAll("webview[data-browser-tab]")) {
            try {
                if (guest.getWebContentsId() === ${contents.id})
                    return { blockId: guest.dataset.browserBlock, key: guest.dataset.browserTab };
            } catch {}
        }
        return null;
    })()`);
    if (!tab?.blockId || !tab?.key) throw new Error("The browser tab is no longer available.");
    return tab;
}

export async function createCdpTab(url: string, session: Electron.Session, tabId: string): Promise<Electron.WebContents> {
    if (!/^https?:\/\/|^about:blank$/i.test(url)) throw new Error("Use an HTTP(S) URL or about:blank.");
    const view = getWaveTabView(tabId);
    if (!view || view.webContents.isDestroyed()) throw new Error("Open the Wave tab that owns this browser.");
    const key = "web:tab:" + uuidv7();
    await RpcApi.CreateBlockCommand(ElectronWshClient, {
        tabid: view.waveTabId,
        blockdef: { meta: { view: "web", url, "web:hide-first": true, "web:active-tab": key, [key]: url } as MetaType },
        focused: true,
    });
    for (let attempt = 0; attempt < 100 && !view.webContents.isDestroyed(); attempt++) {
        const id = await view.webContents.executeJavaScript(`(() => {
            const guest = document.querySelector('webview[data-browser-tab="${key}"]');
            try { return guest?.getWebContentsId(); } catch { return null; }
        })()`);
        const contents = id && webContents.fromId(id);
        if (contents && !contents.isDestroyed() && contents.session === session) return contents;
        await setTimeout(50);
    }
    throw new Error("Wave did not mount the new browser tab.");
}

export async function activateCdpTab(contents: Electron.WebContents) {
    const { blockId, key } = await findBrowserTab(contents);
    const host = contents.hostWebContents;
    const win = getWaveWindowByWebContentsId(host.id);
    const view = getWaveTabViewByWebContentsId(host.id);
    if (win && view && win.activeTabView !== view) await win.setActiveTab(view.waveTabId, true);
    await RpcApi.SetMetaCommand(ElectronWshClient, { oref: "block:" + blockId, meta: { "web:active-tab": key } as MetaType });
}

export async function closeCdpTab(contents: Electron.WebContents) {
    const { blockId, key } = await findBrowserTab(contents);
    const ref = "block:" + blockId;
    const meta = await RpcApi.GetMetaCommand(ElectronWshClient, { oref: ref });
    const keys = Object.keys(meta).filter((candidate) => candidate.startsWith("web:tab:"));
    if (!meta["web:hide-first"]) keys.unshift("url");
    if (!keys.includes(key)) return;
    const next = keys.find((candidate) => candidate !== key);
    if (!next) {
        await RpcApi.DeleteBlockCommand(ElectronWshClient, { blockid: blockId });
        return;
    }
    const updates = key === "url" ? { "web:hide-first": true } : { [key]: null };
    if (key === meta["web:active-tab"]) updates["web:active-tab"] = next;
    await RpcApi.SetMetaCommand(ElectronWshClient, { oref: ref, meta: updates as MetaType });
}

export function getCdpWindow(contents: Electron.WebContents) {
    const host = contents.hostWebContents;
    const window = host && getWaveWindowByWebContentsId(host.id);
    if (!window || window.isDestroyed()) throw new Error("The Wave window is closed.");
    const { x, y, width, height } = window.getBounds();
    const windowState = window.isFullScreen() ? "fullscreen" : window.isMinimized() ? "minimized"
        : window.isMaximized() ? "maximized" : "normal";
    return { windowId: window.id, bounds: { left: x, top: y, width, height, windowState } };
}
