// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 使用模拟 Wave 环境与 WebView 模型。
// [OUTPUT]: 验证主页、浏览器菜单和网页预览占位。
// [POS]: 覆盖无主页配置时的空白页与原有菜单入口。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import { globalStore } from "@/app/store/jotaiStore";
import { makeMockWaveEnv } from "@/preview/mock/mockwaveenv";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { atom } from "jotai";
import { getWebPreviewDisplayUrl, WebViewModel, WebViewPreviewFallback } from "./webview";

describe("webview preview fallback", () => {
    it("shows the requested URL", () => {
        const markup = renderToStaticMarkup(<WebViewPreviewFallback url="https://waveterm.dev/docs" />);

        expect(markup).toContain("electron webview unavailable");
        expect(markup).toContain("https://waveterm.dev/docs");
    });

    it("falls back to about:blank when no URL is available", () => {
        expect(getWebPreviewDisplayUrl("")).toBe("about:blank");
        expect(getWebPreviewDisplayUrl(null)).toBe("about:blank");
    });

    it("opens a blank homepage and keeps browser actions alongside CDP and proxy settings", () => {
        const model = new WebViewModel({
            blockId: "webview-blank-home",
            nodeModel: { isFocused: atom(true), focusNode: () => {} } as any,
            tabModel: {} as any,
            waveEnv: makeMockWaveEnv({ settings: {} }),
        });

        expect(globalStore.get(model.homepageUrl)).toBe("about:blank");
        const menu = model.getSettingsMenuItems();
        expect(menu[0].label).toBe("CDP and Proxy Settings");
        expect(menu.map(({ label }) => label)).toEqual(expect.arrayContaining([
            "Set Block Homepage",
            "Set Default Homepage",
            "User Agent Type",
            "Set Zoom Factor",
            "Open DevTools",
            "Clear History",
            "Clear Cookies and Storage",
        ]));
    });

    it("uses the supplied env for homepage atoms and config updates", async () => {
        const blockId = "webview-env-block";
        const env = makeMockWaveEnv({
            settings: {
                "web:defaulturl": "https://default.example",
            },
            mockWaveObjs: {
                [`block:${blockId}`]: {
                    otype: "block",
                    oid: blockId,
                    version: 1,
                    meta: {
                        pinnedurl: "https://block.example",
                    },
                } as Block,
            },
        });
        const model = new WebViewModel({
            blockId,
            nodeModel: {
                isFocused: atom(true),
                focusNode: () => {},
            } as any,
            tabModel: {} as any,
            waveEnv: env,
        });

        expect(globalStore.get(model.homepageUrl)).toBe("https://block.example");

        await model.setHomepageUrl("https://global.example", "global");

        expect(globalStore.get(model.homepageUrl)).toBe("https://global.example");
        expect(globalStore.get(env.getSettingsKeyAtom("web:defaulturl"))).toBe("https://global.example");
        expect(globalStore.get(env.wos.getWaveObjectAtom<Block>(`block:${blockId}`))?.meta?.pinnedurl).toBeUndefined();
    });
});
