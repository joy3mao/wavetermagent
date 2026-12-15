// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 读取 WebView 内的文档宽度和原生缩放。
// [OUTPUT]: 设置单个网页的自动或手动缩放。
// [POS]: 在网页文档内缩放，保留共用会话的独立区块。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import type { WebviewTag } from "electron";

// 此函数会序列化到 WebView 中执行。只依赖网页上下文和传入值。
export function zoomPageToWidth(manualZoom: number | null, nativeZoom: number): number {
    const marker = Symbol.for("waveterm.webview.zoom");
    type ZoomOverride = { value: string; priority: string; applied: string };
    const root = document.documentElement as HTMLElement & { [marker]?: ZoomOverride };
    if (root == null || root.clientWidth === 0) {
        return 1;
    }
    const previous = root[marker];
    const style = root.style;
    if (
        previous != null &&
        style.getPropertyValue("zoom") === previous.applied &&
        style.getPropertyPriority("zoom") === "important"
    ) {
        style.setProperty("zoom", previous.value, previous.priority);
    }
    delete root[marker];

    const original = style.getPropertyValue("zoom");
    const priority = style.getPropertyPriority("zoom");
    const authoredZoom = Number(getComputedStyle(root).zoom) || 1;
    const baseline = authoredZoom / nativeZoom;
    let factor = manualZoom;
    if (factor == null) {
        // 在同一任务内测量未缩放宽度。避免用上次的适配结果计算新比例。
        if (nativeZoom !== 1) {
            style.setProperty("zoom", String(baseline), "important");
        }
        const viewport = root.clientWidth;
        const content = Math.max(root.scrollWidth, document.scrollingElement?.scrollWidth ?? 0);
        factor = content > viewport + 1 ? Math.max(0.25, Math.floor((viewport / content) * 1000) / 1000) : 1;
        if (nativeZoom !== 1) {
            style.setProperty("zoom", original, priority);
        }
    }
    const target = baseline * factor;
    if (Math.abs(target - authoredZoom) > 0.00001) {
        style.setProperty("zoom", String(target), "important");
        root[marker] = { value: original, priority, applied: style.getPropertyValue("zoom") };
    }
    return factor;
}

export function watchWebViewZoom(webview: WebviewTag, zoom: number | null): () => void {
    let frame: number | undefined;
    const update = () => {
        if (frame != null) return;
        frame = requestAnimationFrame(() => {
            frame = undefined;
            if (!webview.isConnected || webview.clientWidth === 0) return;
            try {
                const nativeZoom = webview.getZoomFactor() || 1;
                const args = JSON.stringify([zoom, nativeZoom]);
                void webview.executeJavaScript(`(${zoomPageToWidth.toString()})(...${args})`).catch(() => {
                    // 导航切换时，旧文档可能已销毁。新文档会收到 dom-ready。
                });
            } catch {
                // WebView 可能在布局刷新时脱离宿主。
            }
        });
    };
    const observer = zoom == null ? new ResizeObserver(update) : undefined;
    observer?.observe(webview);
    webview.addEventListener("dom-ready", update);
    webview.addEventListener("did-finish-load", update);
    webview.addEventListener("did-navigate-in-page", update);
    update();
    return () => {
        if (frame != null) cancelAnimationFrame(frame);
        observer?.disconnect();
        webview.removeEventListener("dom-ready", update);
        webview.removeEventListener("did-finish-load", update);
        webview.removeEventListener("did-navigate-in-page", update);
    };
}
