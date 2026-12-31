// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 使用模拟 Wave 环境与 WebView 模型。
// [OUTPUT]: 验证主页、浏览器菜单、预览占位和地址栏导航。
// [POS]: 覆盖输入法确认、裸域名回退和独立的浏览器设置入口。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import { globalStore } from "@/app/store/jotaiStore";
import { makeMockWaveEnv } from "@/preview/mock/mockwaveenv";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { atom } from "jotai";
import { getWebPreviewDisplayUrl, WebViewModel, WebViewPreviewFallback } from "./webview";

function makeAddressModel() {
    return new WebViewModel({
        blockId: "webview-address",
        nodeModel: { isFocused: atom(true), focusNode: () => {} } as any,
        tabModel: {} as any,
        waveEnv: makeMockWaveEnv({ settings: {} }),
    });
}

describe("browser address bar", () => {
    it("leaves composing Enter to the IME and submits the committed text on the next Enter", () => {
        const model = makeAddressModel();
        const load = vi.spyOn(model, "loadUrl").mockImplementation(() => {});
        const input = { value: "bai du", blur: vi.fn() };
        const pressEnter = (isComposing: boolean, keyCode: number) => model.handleKeyDown({
            key: "Enter", code: "Enter", currentTarget: input, nativeEvent: { isComposing, keyCode },
        } as unknown as React.KeyboardEvent<HTMLInputElement>);
        model.urlInputRef.current = input as unknown as HTMLInputElement;
        pressEnter(true, 13);
        pressEnter(false, 229);
        expect(load).not.toHaveBeenCalled();
        expect(input.blur).not.toHaveBeenCalled();
        input.value = "baidu";
        pressEnter(false, 13);
        expect(load).toHaveBeenCalledExactlyOnceWith("baidu", "enter");
        expect(input.blur).toHaveBeenCalledOnce();
    });

    it("starts bare domains with HTTP and leaves a successful load to the browser", async () => {
        const model = makeAddressModel();
        const guest = new EventTarget();
        const loadURL = vi.fn<(url: string) => Promise<void>>().mockResolvedValue(undefined);
        model.webviewRef.current = Object.assign(guest, { loadURL, getURL: () => "about:blank" }) as unknown as Electron.WebviewTag;
        await model.loadUrlPromise("internal.example/path?x=1#top", "enter");
        expect(loadURL).toHaveBeenCalledExactlyOnceWith("http://internal.example/path?x=1#top");
    });

    it.each([
        ["internal.example:8080/path?x=1#top", "ERR_EMPTY_RESPONSE", true, true],
        ["internal.example", "ERR_CONNECTION_TIMED_OUT", true, true],
        ["internal.example", "ERR_CERT_AUTHORITY_INVALID", true, false],
        ["https://internal.example", "ERR_CONNECTION_REFUSED", true, false],
        ["http://internal.example", "ERR_CONNECTION_REFUSED", true, false],
        ["internal.example", "ERR_CONNECTION_REFUSED", false, false],
    ])("handles an address load of %s with %s", async (address, errorDescription, isMainFrame, retry) => {
        const model = makeAddressModel();
        const guest = new EventTarget();
        const loadURL = vi.fn<(url: string) => Promise<void>>().mockImplementationOnce(async (url) => {
            guest.dispatchEvent(Object.assign(new Event("did-fail-load"), { validatedURL: new URL(url).href, errorDescription, isMainFrame }));
            throw new Error(errorDescription);
        }).mockResolvedValueOnce(undefined);
        model.webviewRef.current = Object.assign(guest, { loadURL, getURL: () => "about:blank" }) as unknown as Electron.WebviewTag;
        const result = model.loadUrlPromise(address, "enter");
        if (retry) {
            await result;
            expect(loadURL).toHaveBeenNthCalledWith(1, "http://" + address);
            expect(loadURL).toHaveBeenLastCalledWith("https://" + address);
            expect(loadURL).toHaveBeenCalledTimes(2);
        } else {
            await expect(result).rejects.toThrow(errorDescription);
            expect(loadURL).toHaveBeenCalledOnce();
        }
    });
});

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
        expect(menu.map(({ label }) => label)).not.toContain("Set Block Homepage");
        expect(menu.map(({ label }) => label)).not.toContain("Set Default Homepage");
        expect(menu.map(({ label }) => label)).toEqual(expect.arrayContaining([
            "User Agent Type",
            "Set Zoom Factor",
            "Open DevTools",
            "Clear History",
            "Clear Cookies and Storage",
        ]));
    });

    it("keeps an existing block homepage when global settings change", async () => {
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

        await env.rpc.SetConfigCommand(null, { "web:defaulturl": "https://global.example" });

        expect(globalStore.get(model.homepageUrl)).toBe("https://block.example");
        expect(globalStore.get(env.getSettingsKeyAtom("web:defaulturl"))).toBe("https://global.example");
        expect(globalStore.get(env.wos.getWaveObjectAtom<Block>(`block:${blockId}`))?.meta?.pinnedurl).toBe("https://block.example");
    });
});
