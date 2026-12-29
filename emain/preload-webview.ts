// Copyright 2025, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 接收网页的鼠标侧键和文本提示。
// [OUTPUT]: 转发浏览器导航和文本提示。
// [POS]: 网页保留同步 prompt 接口。主进程负责显示输入框。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("waveWebPrompt", (message: string, initialValue: string) =>
    ipcRenderer.sendSync("webview-prompt", message, initialValue)
);
contextBridge.executeInMainWorld({
    func: () => {
        const showPrompt = (window as unknown as {
            waveWebPrompt: (message: string, initialValue: string) => string | null;
        }).waveWebPrompt;
        window.prompt = function prompt(message = "", initialValue = "") {
            return showPrompt(String(message), String(initialValue));
        };
    },
});

document.addEventListener("mouseup", (event) => {
    // Mouse button 3 = back, button 4 = forward
    if (!event.isTrusted) {
        return;
    }
    if (event.button === 3 || event.button === 4) {
        event.preventDefault();
        ipcRenderer.send("webview-mouse-navigate", event.button === 3 ? "back" : "forward");
    }
});

console.log("loaded wave preload-webview.ts");
