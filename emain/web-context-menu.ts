// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 读取 Electron 右键命中的链接、图片、选区与编辑权限。
 * [OUTPUT]: 为网页和网页弹窗绑定原生菜单。图片保存交给宿主窗口。
 * [POS]: 编辑和元素检查只作用于右击的网页。检查坐标使用网页内的原始位置。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

import { clipboard, Menu, type ContextMenuParams, type MenuItemConstructorOptions, type WebContents } from "electron";

type SaveImage = (contents: WebContents, url: string) => void;

export function webMenuItems(contents: WebContents, params: ContextMenuParams, saveImage: SaveImage, translate = (text: string) => text, prepareInspector?: () => void) {
    const items: MenuItemConstructorOptions[] = [];
    const { editFlags, isEditable, linkURL, srcURL, mediaType, hasImageContents } = params;

    function add(label: string, action: () => void, enabled = true) {
        items.push({
            label: translate(label),
            enabled,
            click: () => {
                if (enabled && !contents.isDestroyed()) action();
            },
        });
    }
    function separate() {
        if (items.length) items.push({ type: "separator" });
    }

    if (linkURL) {
        add("Copy Link Address", () => clipboard.writeText(linkURL));
        if (params.linkText) add("Copy Link Text", () => clipboard.writeText(params.linkText));
    }
    if (mediaType === "image" && (srcURL || hasImageContents)) {
        separate();
        if (hasImageContents) add("Copy Image", () => contents.copyImageAt(params.x, params.y));
        if (srcURL) {
            add("Copy Image Address", () => clipboard.writeText(srcURL));
            add("Save Image", () => saveImage(contents, srcURL));
        }
    }
    if (isEditable) {
        separate();
        add("Undo", () => contents.undo(), editFlags.canUndo);
        add("Redo", () => contents.redo(), editFlags.canRedo);
        separate();
        add("Cut", () => contents.cut(), editFlags.canCut);
        add("Copy", () => contents.copy(), editFlags.canCopy);
        add("Paste", () => contents.paste(), editFlags.canPaste);
        if (editFlags.canEditRichly) {
            add("Paste as Plain Text", () => contents.pasteAndMatchStyle(), editFlags.canPaste);
        }
        add("Select All", () => contents.selectAll(), editFlags.canSelectAll);
    } else if (params.selectionText) {
        separate();
        add("Copy", () => contents.copy(), editFlags.canCopy);
    }
    separate();
    add("Inspect Element", () => {
        prepareInspector?.();
        contents.inspectElement(params.x, params.y);
        contents.devToolsWebContents?.focus();
    });
    return items;
}

export function attachWebContextMenu(contents: WebContents, saveImage: SaveImage, translate = (text: string) => text, prepareInspector?: () => void) {
    contents.on("context-menu", (event, params) => {
        event.preventDefault();
        Menu.buildFromTemplate(webMenuItems(contents, params, saveImage, translate, prepareInspector)).popup({ frame: params.frame });
    });
}
