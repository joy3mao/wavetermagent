// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 模拟 Electron 网页命中信息与编辑权限。
 * [OUTPUT]: 验证剪贴板目标、编辑权限、图片操作和元素定位。
 * [POS]: 隔离系统剪贴板，检查菜单回调只操作右击的网页。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

import { clipboard, type ContextMenuParams, type WebContents } from "electron";
import { expect, it, vi } from "vitest";
import { webMenuItems } from "./web-context-menu";

vi.mock("electron", () => ({ clipboard: { writeText: vi.fn() } }));

function fixture(params: Partial<ContextMenuParams>, flags: Partial<Electron.EditFlags> = {}) {
    const wc = {
        isDestroyed: vi.fn(() => false),
        copy: vi.fn(),
        paste: vi.fn(),
        cut: vi.fn(),
        selectAll: vi.fn(),
        copyImageAt: vi.fn(),
        inspectElement: vi.fn(),
        devToolsWebContents: null as { focus: () => void } | null,
    };
    const save = vi.fn();
    const items = webMenuItems(wc as unknown as WebContents, { ...params, editFlags: flags } as ContextMenuParams, save);
    const item = (label: string) => items.find((entry) => entry.label === label);
    const click = (label: string) => item(label).click(null, null, null);
    return { wc, save, item, click, items };
}

it("复制网页选区，不提供粘贴", () => {
    const { click, wc, item } = fixture({ selectionText: "selected" }, { canCopy: true });
    click("Copy");
    expect(wc.copy).toHaveBeenCalledOnce();
    expect(item("Paste")).toBeUndefined();
});

it("编辑命令遵循网页权限，页面关闭后丢弃点击", () => {
    const { click, wc, item } = fixture({ isEditable: true }, { canPaste: true, canCopy: false, canCut: false });
    expect(item("Copy").enabled).toBe(false);
    expect(item("Cut").enabled).toBe(false);
    click("Paste");
    wc.isDestroyed.mockReturnValue(true);
    click("Paste");
    expect(wc.paste).toHaveBeenCalledOnce();
});

it("图片链接分别复制链接与图片地址，并保留保存图片", () => {
    const linkURL = "https://example.org/item?id=3#detail";
    const srcURL = "https://example.org/item.png";
    const { click, wc, save } = fixture({ linkURL, srcURL, mediaType: "image", hasImageContents: true, x: 20, y: 8 });
    click("Copy Link Address");
    expect(clipboard.writeText).toHaveBeenLastCalledWith(linkURL);
    click("Copy Image Address");
    expect(clipboard.writeText).toHaveBeenLastCalledWith(srcURL);
    click("Copy Image");
    expect(wc.copyImageAt).toHaveBeenCalledWith(20, 8);
    click("Save Image");
    expect(save).toHaveBeenCalledWith(wc, srcURL);
});

it("普通区域只保留查看元素，使用网页原始坐标", () => {
    const { click, items, wc } = fixture({ x: 31, y: 74, pageURL: "https://example.org/" });
    expect(items.map((entry) => entry.label)).toEqual(["Inspect Element"]);
    click("Inspect Element");
    expect(wc.inspectElement).toHaveBeenCalledWith(31, 74);
});

it("链接菜单保留复制功能，并将已打开的开发者工具定位到链接", () => {
    const { click, item, wc } = fixture({ x: 120, y: 21, linkURL: "https://example.org/" });
    wc.devToolsWebContents = { focus: vi.fn() };
    expect(item("Copy Link Address")).toBeDefined();
    click("Inspect Element");
    expect(wc.inspectElement).toHaveBeenCalledWith(120, 21);
    expect(wc.devToolsWebContents.focus).toHaveBeenCalledOnce();
});
