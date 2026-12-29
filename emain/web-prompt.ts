// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 接收内置浏览器的文本提示和发起网页。
// [OUTPUT]: 显示所属窗口的输入框，返回输入文本或 null。
// [POS]: 对话框在独立渲染进程运行。网页销毁或导航离开时结束提示。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import { BrowserWindow, type BaseWindow, type WebContents } from "electron";
import { appMenuText } from "./emain-menu";

const activePrompts = new WeakSet<BaseWindow>();
const promptPage = `<!doctype html>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
    :root { color-scheme: light dark; font: 14px system-ui, sans-serif; }
    body { margin: 0; padding: 20px; }
    p { margin: 0 0 12px; overflow-wrap: anywhere; }
    #origin { font-weight: 600; }
    #message { max-height: 95px; overflow: auto; white-space: pre-wrap; }
    label, input { display: block; }
    input { box-sizing: border-box; width: 100%; padding: 6px 8px; font: inherit; }
    footer { display: flex; gap: 10px; justify-content: flex-end; margin-top: 16px; }
    button { min-width: 72px; padding: 5px 12px; font: inherit; }
</style>
<form>
    <p id="origin"></p>
    <label for="value" id="message"></label>
    <input id="value" type="text" autocomplete="off">
    <footer>
        <button id="cancel" type="button"></button>
        <button id="accept" type="submit"></button>
    </footer>
</form>`;

function collectInput(origin: string, message: string, initialValue: string, cancel: string, accept: string) {
    return new Promise<string | null>((resolve) => {
        const input = document.querySelector<HTMLInputElement>("#value");
        document.querySelector("#origin").textContent = origin;
        document.querySelector("#message").textContent = message;
        document.querySelector("#cancel").textContent = cancel;
        document.querySelector("#accept").textContent = accept;
        input.value = initialValue;
        document.querySelector("form").addEventListener("submit", (event) => {
            event.preventDefault();
            resolve(input.value);
        });
        document.querySelector("#cancel").addEventListener("click", () => resolve(null));
        document.addEventListener("keydown", (event) => {
            if (event.key === "Escape" && !event.isComposing) resolve(null);
        });
        input.focus();
        input.select();
    });
}

export async function showWebPrompt(
    parent: BaseWindow,
    guest: WebContents,
    origin: string,
    message: string,
    initialValue: string
): Promise<string | null> {
    if (activePrompts.has(parent)) return null;
    const popup = new BrowserWindow({
        parent,
        modal: true,
        show: false,
        width: 480,
        height: 300,
        maximizable: false,
        minimizable: false,
        resizable: false,
        title: appMenuText("Website Prompt"),
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    activePrompts.add(parent);
    const dismiss = () => {
        if (!popup.isDestroyed()) popup.destroy();
    };
    const onNavigate = (details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>) => {
        if (details.isMainFrame && !details.isSameDocument) dismiss();
    };
    guest.once("destroyed", dismiss);
    guest.on("did-start-navigation", onNavigate);
    popup.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    popup.webContents.on("will-frame-navigate", (event) => event.preventDefault());
    const closed = new Promise<null>((resolve) => popup.once("closed", () => resolve(null)));
    try {
        await popup.loadURL("data:text/html;charset=utf-8," + encodeURIComponent(promptPage));
        if (popup.isDestroyed()) return null;
        const args = [origin, message, initialValue, appMenuText("Cancel"), appMenuText("OK")];
        const answer = popup.webContents.executeJavaScript(`(${collectInput.toString()})(...${JSON.stringify(args)})`);
        popup.show();
        return await Promise.race([answer, closed]);
    } catch (error) {
        if (!popup.isDestroyed()) console.error("Could not open the website prompt", error);
        return null;
    } finally {
        activePrompts.delete(parent);
        guest.removeListener("destroyed", dismiss);
        guest.removeListener("did-start-navigation", onNavigate);
        dismiss();
    }
}
