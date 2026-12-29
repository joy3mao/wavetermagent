// Copyright 2025, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 监听网页中可信的鼠标侧键事件。
// [OUTPUT]: 向主进程发送后退和前进指令。
// [POS]: 只桥接侧键导航。主进程负责原生右键菜单。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import { ipcRenderer } from "electron";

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
