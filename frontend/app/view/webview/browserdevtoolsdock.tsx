// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 接收当前网页的开发者工具 ID 与原生窗口接口。
// [OUTPUT]: 在浏览器底部预留停靠区域和关闭按钮。
// [POS]: 向主进程同步可见区域，避免原生工具遮盖设置面板或弹窗。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import { fireAndForget } from "@/util/util";
import type { UiText } from "@/util/ui-language";
import { useLayoutEffect, useRef } from "react";
import type { WebViewEnv } from "./webviewenv";

export function BrowserDevToolsDock({ id, electron, t }: { id: number; electron: WebViewEnv["electron"]; t: UiText }) {
    const area = useRef<HTMLDivElement>(null);
    useLayoutEffect(() => {
        let frame: number;
        let last: Electron.Rectangle | null = null;
        function update() {
            frame = requestAnimationFrame(update);
            const element = area.current;
            const rect = element?.getBoundingClientRect();
            // 圆角和边缘控件可能盖住角落，用面板中心判断整块遮挡。
            const visible = rect?.width > 0 && rect.height > 0 && document.visibilityState === "visible" &&
                element === document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
            const next = visible ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height } : null;
            if (next?.x === last?.x && next?.y === last?.y && next?.width === last?.width && next?.height === last?.height) return;
            last = next;
            electron.setBrowserDevToolsBounds(id, next);
        }
        update();
        return () => {
            cancelAnimationFrame(frame);
            electron.setBrowserDevToolsBounds(id, null);
        };
    }, [electron, id]);

    return (
        <section aria-label={t("Developer Tools")} className="flex h-[45%] min-h-0 shrink-0 flex-col border-t border-border bg-background">
            <header className="flex h-6 shrink-0 items-center justify-between px-2 text-xs">
                <span>{t("Developer Tools")}</span>
                <button type="button" aria-label={t("Close DevTools")}
                    onClick={() => fireAndForget(() => electron.setBrowserDevToolsOpen(id, false))}>×</button>
            </header>
            <div ref={area} className="min-h-0 flex-1" />
        </section>
    );
}
