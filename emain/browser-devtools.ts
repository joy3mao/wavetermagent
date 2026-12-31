// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 接收浏览器网页、所属 Wave 窗口和标签视图、停靠区域坐标。
// [OUTPUT]: 创建、定位并销毁浏览器内的 Chromium 开发者工具。
// [POS]: 工具视图在窗口内叠放于活动标签视图上方，调试目标属于单个网页。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import { WebContentsView, type Rectangle, type WebContents } from "electron";
import type { WaveTabView } from "./emain-tabview";
import type { WaveBrowserWindow } from "./emain-window";

type BrowserDevToolsPanel = {
    view: WebContentsView;
    win: WaveBrowserWindow;
    tab: WaveTabView;
    rect: Rectangle | null;
    close: () => void;
};
const panels = new Map<number, BrowserDevToolsPanel>();

export function setBrowserDevToolsOpen(win: WaveBrowserWindow, tab: WaveTabView, guest: WebContents, open: boolean) {
    const id = guest.id;
    const existing = panels.get(id);
    if (!open) {
        existing?.close();
        return;
    }
    if (existing) return;

    const host = tab.webContents;
    if (guest.isDevToolsOpened()) guest.closeDevTools();
    const view = new WebContentsView({
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    const frontend = view.webContents;
    view.setVisible(false);
    // 与标签视图同层放置，确保原生工具不会被网页的合成表面盖住。
    win.contentView.addChildView(view);
    const dispose = () => {
        if (panels.get(id)?.view !== view) return;
        panels.delete(id);
        guest.removeListener("devtools-closed", dispose);
        guest.removeListener("destroyed", dispose);
        host.removeListener("destroyed", dispose);
        if (!win.isDestroyed()) win.contentView.removeChildView(view);
        if (!frontend.isDestroyed()) frontend.close({ waitForBeforeUnload: false });
        if (!host.isDestroyed()) host.send("browser-devtools-changed", id, false);
    };
    panels.set(id, {
        view,
        win,
        tab,
        rect: null,
        close: () => {
            if (!guest.isDestroyed()) guest.closeDevTools();
            dispose();
        },
    });
    guest.once("devtools-closed", dispose);
    guest.once("destroyed", dispose);
    host.once("destroyed", dispose);
    frontend.once("destroyed", dispose);
    try {
        guest.setDevToolsWebContents(frontend);
        guest.openDevTools({ mode: "detach", activate: false });
        host.send("browser-devtools-changed", id, true);
    } catch (error) {
        dispose();
        throw error;
    }
}

export function setBrowserDevToolsBounds(guestId: number, rect: Rectangle | null) {
    const panel = panels.get(guestId);
    if (!panel) return;
    panel.rect = rect;
    positionBrowserDevTools(panel);
}

export function layoutBrowserDevTools(win: WaveBrowserWindow) {
    for (const panel of panels.values()) {
        if (panel.win !== win) continue;
        if (panel.tab === win.activeTabView) win.contentView.addChildView(panel.view);
        positionBrowserDevTools(panel);
    }
}

function positionBrowserDevTools(panel: BrowserDevToolsPanel) {
    const { win, tab, rect } = panel;
    if (win.isDestroyed()) return;
    if (rect == null || win.activeTabView !== tab) {
        panel.view.setVisible(false);
        return;
    }
    const zoom = tab.webContents.getZoomFactor();
    const { x, y, width, height } = tab.getBounds();
    const left = Math.max(0, Math.round(rect.x * zoom));
    const top = Math.max(0, Math.round(rect.y * zoom));
    const right = Math.min(width, Math.round((rect.x + rect.width) * zoom));
    const bottom = Math.min(height, Math.round((rect.y + rect.height) * zoom));
    if (right <= left || bottom <= top) {
        panel.view.setVisible(false);
        return;
    }
    panel.view.setBounds({ x: x + left, y: y + top, width: right - left, height: bottom - top });
    panel.view.setVisible(true);
}
