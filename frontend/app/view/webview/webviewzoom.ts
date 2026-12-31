// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 读取 WebView 内的文档宽度和原生缩放。
// [OUTPUT]: 设置网页的自动或手动缩放。
// [POS]: 用 Chromium 页面缩放保持网页视口与元素坐标一致。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import type { WebviewTag } from "electron";

const WidthTolerance = 2;
const GetPageWidths = `(() => {
    const root = document.documentElement;
    return [root.clientWidth, Math.max(root.scrollWidth, document.scrollingElement?.scrollWidth ?? 0)];
})()`;

export function watchWebViewZoom(webview: WebviewTag, zoom: number | null): () => void {
    let frame: number | undefined;
    let revision = 0;
    let minContentWidth = 0;

    async function apply(currentRevision: number) {
        if (!webview.isConnected || webview.clientWidth === 0) return;
        const currentZoom = webview.getZoomFactor() || 1;
        if (zoom != null) {
            if (currentZoom !== zoom) webview.setZoomFactor(zoom);
            return;
        }

        const [viewport, content]: [number, number] = await webview.executeJavaScript(GetPageWidths);
        if (viewport === 0 || currentRevision !== revision || !webview.isConnected || webview.clientWidth === 0) return;
        if (content > viewport + WidthTolerance) {
            minContentWidth = content;
        } else if (currentZoom === 1) {
            minContentWidth = 0;
        }

        // 网页宽度使用当前 CSS 像素。换算为原生视口宽度后计算缩放比例。
        const availableWidth = viewport * currentZoom;
        const target = availableWidth + WidthTolerance < minContentWidth
            ? Math.max(0.25, Math.floor((availableWidth / minContentWidth) * 1000) / 1000)
            : 1;
        if (Math.abs(target - currentZoom) < 0.002) return;
        webview.setZoomFactor(target);
        // 恢复 100% 后按当前断点复核。导航可能继承同源网页的缩放级别。
        if (target === 1) update();
    }

    function update() {
        revision++;
        if (frame != null) return;
        frame = requestAnimationFrame(() => {
            frame = undefined;
            void apply(revision).catch(() => {
                // 导航和布局切换时，旧文档或 WebView 可能已销毁。
            });
        });
    }

    function reset() {
        minContentWidth = 0;
        update();
    }

    const observer = zoom == null ? new ResizeObserver(update) : undefined;
    observer?.observe(webview);
    webview.addEventListener("dom-ready", reset);
    webview.addEventListener("did-finish-load", update);
    webview.addEventListener("did-navigate-in-page", update);
    update();
    return () => {
        revision++;
        if (frame != null) cancelAnimationFrame(frame);
        observer?.disconnect();
        webview.removeEventListener("dom-ready", reset);
        webview.removeEventListener("did-finish-load", update);
        webview.removeEventListener("did-navigate-in-page", update);
    };
}
