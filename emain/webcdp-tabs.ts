// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 接收 CDP 标签操作及专用会话的 WebContents。
// [OUTPUT]: 提供浏览器标签操作、输入排序和所属窗口尺寸。
// [POS]: 按窗口串行转发 CDP 输入。按需将焦点交给实际挂载的 WebView。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import { RpcApi } from "@/app/store/wshclientapi";
import { type BaseWindow, webContents } from "electron";
import { setTimeout } from "node:timers/promises";
import { v7 as uuidv7 } from "uuid";
import { getWaveTabView, getWaveTabViewByWebContentsId } from "./emain-tabview";
import { getWaveWindowByWebContentsId } from "./emain-window";
import { ElectronWshClient } from "./emain-wsh";

type BrowserTab = { blockId: string; key: string; active: boolean; focused: boolean };
const inputQueues = new WeakMap<BaseWindow, Promise<unknown>>();
const lastFocusedGuests = new WeakMap<BaseWindow, number>();

async function findBrowserTab(contents: Electron.WebContents, focus = false, resetFocus = false): Promise<BrowserTab> {
    const host = contents.hostWebContents;
    if (!host || host.isDestroyed()) throw new Error("The Wave tab is closed.");
    const tab = await host.executeJavaScript(`(() => {
        for (const guest of document.querySelectorAll("webview[data-browser-tab]")) {
            try {
                if (guest.getWebContentsId() !== ${contents.id}) continue;
                const active = !!guest.dataset.blockid;
                const visible = active && guest.getClientRects().length > 0;
                if (${focus} && visible) {
                    if (${resetFocus}) {
                        // 切换 guest 时先让 Chromium 离开前一个网页的焦点树。
                        const body = document.body;
                        const previousTabIndex = body.getAttribute("tabindex");
                        body.tabIndex = -1;
                        try {
                            body.focus({ preventScroll: true });
                        } finally {
                            if (previousTabIndex == null) body.removeAttribute("tabindex");
                            else body.setAttribute("tabindex", previousTabIndex);
                        }
                    }
                    if (document.activeElement !== guest) guest.focus({ preventScroll: true });
                }
                return {
                    blockId: guest.dataset.browserBlock,
                    key: guest.dataset.browserTab,
                    active,
                    focused: visible && document.activeElement === guest,
                };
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

function requireTabOwner(contents: Electron.WebContents) {
    const host = contents.hostWebContents;
    const win = host && getWaveWindowByWebContentsId(host.id);
    const view = host && getWaveTabViewByWebContentsId(host.id);
    if (!win || win.isDestroyed() || !view) throw new Error("The Wave tab is closed.");
    return { win, view };
}

export async function dispatchCdpInput<T>(contents: Electron.WebContents, focusPage: boolean, run: () => Promise<T>): Promise<T> {
    const { win, view } = requireTabOwner(contents);
    const previous = inputQueues.get(win);
    const input = (previous ?? Promise.resolve()).catch(() => {}).then(async () => {
        if (win.isDestroyed() || contents.isDestroyed()) throw new Error("The Wave tab is closed.");
        if (!focusPage) return run();
        const switchedWaveTab = win.activeTabView !== view;
        if (switchedWaveTab) await win.setActiveTab(view.waveTabId, true);
        const resetFocus = switchedWaveTab || lastFocusedGuests.get(win) !== contents.id;
        const runOnPage = () => {
            lastFocusedGuests.set(win, contents.id);
            return run();
        };
        const tab = await findBrowserTab(contents, win.activeTabView === view, resetFocus);
        if (tab.focused && win.activeTabView === view && !contents.isDestroyed()) return runOnPage();
        if (!tab.active) {
            await RpcApi.SetMetaCommand(ElectronWshClient, {
                oref: "block:" + tab.blockId,
                meta: { "web:active-tab": tab.key } as MetaType,
            });
        }
        // 等待 Wave 显示目标网页，再把焦点交给承载它的 WebView。
        for (let attempt = 0; attempt < 40 && !win.isDestroyed() && !contents.isDestroyed(); attempt++) {
            if (win.activeTabView === view && (await findBrowserTab(contents, true, resetFocus || !tab.active)).focused &&
                win.activeTabView === view && !contents.isDestroyed()) {
                return runOnPage();
            }
            await setTimeout(25);
        }
        throw new Error("The browser page could not receive focus. Bring the page into view before sending input.");
    });
    inputQueues.set(win, input);
    try {
        return await input;
    } finally {
        if (inputQueues.get(win) === input) inputQueues.delete(win);
    }
}

export function activateCdpTab(contents: Electron.WebContents) {
    return dispatchCdpInput(contents, true, async () => {});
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
