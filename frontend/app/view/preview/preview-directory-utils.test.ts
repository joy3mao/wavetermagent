// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

import { globalStore } from "@/app/store/jotaiStore";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    fileClipboardAtom,
    handleFilesDelete,
    makeCopyName,
    makePasteMenuItem,
    pasteFileClipboard,
} from "./preview-directory-utils";

function makeModel() {
    return {
        formatRemoteUri: async (path: string) => "wsh://local" + path,
        refreshCallback: vi.fn(),
        env: { rpc: { FileCopyCommand: vi.fn(async () => {}), FileMoveCommand: vi.fn(async () => {}) } },
    } as any;
}

const clip = (op: "copy" | "move", isDir = false) => ({
    op,
    files: [{ uri: "wsh://local/src/a.txt", path: "/src/a.txt", name: "a.txt", isDir }],
});

describe("file clipboard", () => {
    beforeEach(() => globalStore.set(fileClipboardAtom, null));

    it("names a same-directory copy", () => {
        expect(makeCopyName("report.txt", false)).toBe("report copy.txt");
        expect(makeCopyName("Makefile", false)).toBe("Makefile copy");
        expect(makeCopyName(".env", false)).toBe(".env copy");
        expect(makeCopyName("v1.2", true)).toBe("v1.2 copy");
    });

    it("copies into another directory and keeps the clipboard for repeated pastes", async () => {
        const model = makeModel();
        globalStore.set(fileClipboardAtom, clip("copy"));
        await pasteFileClipboard(model, "/dest", vi.fn());
        const data = model.env.rpc.FileCopyCommand.mock.calls[0][1];
        expect(data).toMatchObject({ srcuri: "wsh://local/src/a.txt", desturi: "wsh://local/dest" });
        expect(globalStore.get(fileClipboardAtom)).not.toBeNull();
        expect(model.refreshCallback).toHaveBeenCalled();
    });

    it("gives a copy pasted into its own directory a new name", async () => {
        const model = makeModel();
        globalStore.set(fileClipboardAtom, clip("copy"));
        await pasteFileClipboard(model, "/src", vi.fn());
        expect(model.env.rpc.FileCopyCommand.mock.calls[0][1].desturi).toBe("wsh://local/src/a copy.txt");
    });

    it("moves once, marks directories with a trailing slash, and clears the clipboard", async () => {
        const model = makeModel();
        globalStore.set(fileClipboardAtom, {
            op: "move",
            files: [{ uri: "wsh://local/src/dir", path: "/src/dir", name: "dir", isDir: true }],
        });
        await pasteFileClipboard(model, "/dest", vi.fn());
        expect(model.env.rpc.FileMoveCommand.mock.calls[0][1]).toEqual({
            srcuri: "wsh://local/src/dir/",
            desturi: "wsh://local/dest/dir",
        });
        expect(globalStore.get(fileClipboardAtom)).toBeNull();
    });

    it("does nothing when a file is moved into the directory it is already in", async () => {
        const model = makeModel();
        globalStore.set(fileClipboardAtom, clip("move"));
        await pasteFileClipboard(model, "/src", vi.fn());
        expect(model.env.rpc.FileMoveCommand).not.toHaveBeenCalled();
    });

    it("reports a failed move", async () => {
        const model = makeModel();
        model.env.rpc.FileMoveCommand = vi.fn(async () => {
            throw new Error("denied");
        });
        const setErrorMsg = vi.fn();
        globalStore.set(fileClipboardAtom, clip("move"));
        await pasteFileClipboard(model, "/dest", setErrorMsg);
        expect(setErrorMsg.mock.calls[0][0]).toMatchObject({ status: "Move Failed" });
    });

    it("disables Paste when the clipboard is empty and labels it by operation", () => {
        const model = makeModel();
        expect(makePasteMenuItem(model, "/dest", vi.fn())).toMatchObject({ label: "Paste", enabled: false });
        globalStore.set(fileClipboardAtom, clip("copy"));
        expect(makePasteMenuItem(model, "/dest", vi.fn()).label).toBe('Paste "a.txt"');
        globalStore.set(fileClipboardAtom, clip("move"));
        expect(makePasteMenuItem(model, "/dest", vi.fn()).label).toBe('Move "a.txt" Here');
    });

    it("copies every file of a multiple selection", async () => {
        const model = makeModel();
        globalStore.set(fileClipboardAtom, {
            op: "copy",
            files: [
                { uri: "wsh://local/src/a.txt", path: "/src/a.txt", name: "a.txt", isDir: false },
                { uri: "wsh://local/src/b.txt", path: "/src/b.txt", name: "b.txt", isDir: false },
            ],
        });
        await pasteFileClipboard(model, "/dest", vi.fn());
        expect(model.env.rpc.FileCopyCommand).toHaveBeenCalledTimes(2);
        const calls = model.env.rpc.FileCopyCommand.mock.calls.map((c: any) => ({
            srcuri: c[1].srcuri,
            desturi: c[1].desturi,
        }));
        // each source is copied individually into the same destination directory
        expect(calls).toEqual([
            { srcuri: "wsh://local/src/a.txt", desturi: "wsh://local/dest" },
            { srcuri: "wsh://local/src/b.txt", desturi: "wsh://local/dest" },
        ]);
    });

    it("labels a multiple-selection paste by count", () => {
        const model = makeModel();
        globalStore.set(fileClipboardAtom, {
            op: "copy",
            files: [
                { uri: "wsh://local/src/a.txt", path: "/src/a.txt", name: "a.txt", isDir: false },
                { uri: "wsh://local/src/b.txt", path: "/src/b.txt", name: "b.txt", isDir: false },
            ],
        });
        expect(makePasteMenuItem(model, "/dest", vi.fn()).label).toBe("Paste 2 items");
    });

    it("deletes every selected path", async () => {
        const model = makeModel();
        model.env.rpc.FileDeleteCommand = vi.fn(async () => {});
        handleFilesDelete(model, ["/src/a.txt", "/src/b.txt"], vi.fn());
        // handleFilesDelete runs inside fireAndForget; let the async loop finish
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(model.env.rpc.FileDeleteCommand).toHaveBeenCalledTimes(2);
        const deleted = model.env.rpc.FileDeleteCommand.mock.calls.map((c: any) => c[1].path);
        expect(deleted).toEqual(["wsh://local/src/a.txt", "wsh://local/src/b.txt"]);
        expect(model.refreshCallback).toHaveBeenCalled();
    });
});
