// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

import { globalStore } from "@/app/store/jotaiStore";
import { TabRpcClient } from "@/app/store/wshrpcutil";
import { fireAndForget, isBlank } from "@/util/util";
import dayjs from "dayjs";
import { atom, type PrimitiveAtom } from "jotai";
import React from "react";
import { type PreviewModel } from "./preview-model";

export const recursiveError = "recursive flag must be set for directory operations";
export const overwriteError = "set overwrite flag to delete the existing file";
export const mergeError = "set overwrite flag to delete the existing contents or set merge flag to merge the contents";

export const displaySuffixes = {
    B: "b",
    kB: "k",
    MB: "m",
    GB: "g",
    TB: "t",
    KiB: "k",
    MiB: "m",
    GiB: "g",
    TiB: "t",
};

export function getBestUnit(bytes: number, si = false, sigfig = 3): string {
    if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return "-";
    if (bytes === 0) return "0B";

    const units = si ? ["kB", "MB", "GB", "TB"] : ["KiB", "MiB", "GiB", "TiB"];
    const divisor = si ? 1000 : 1024;

    const idx = Math.min(Math.floor(Math.log(bytes) / Math.log(divisor)), units.length);
    const unit = idx === 0 ? "B" : units[idx - 1];
    const value = bytes / Math.pow(divisor, idx);

    return `${parseFloat(value.toPrecision(sigfig))}${displaySuffixes[unit] ?? unit}`;
}

function padDay(day: number) {
    return String(day).padStart(2, " ");
}

export function getLastModifiedTime(unixMillis: number): string {
    const file = dayjs(unixMillis);
    const now = dayjs();

    const day = padDay(file.date());
    const time = file.format("HH:mm");

    if (now.isSame(file, "year")) {
        return `${file.format("MMM")} ${day} ${time}`;
    }

    return `${file.format("YYYY-MM-DD")}`;
}

const iconRegex = /^[a-z0-9- ]+$/;

export function isIconValid(icon: string): boolean {
    if (isBlank(icon)) {
        return false;
    }
    return icon.match(iconRegex) != null;
}

export function getSortIcon(sortType: string | boolean): React.ReactNode {
    switch (sortType) {
        case "asc":
            return <i className="fa-solid fa-chevron-up dir-table-head-direction"></i>;
        case "desc":
            return <i className="fa-solid fa-chevron-down dir-table-head-direction"></i>;
        default:
            return null;
    }
}

export function cleanMimetype(input: string): string {
    const truncated = input.split(";")[0];
    return truncated.trim();
}

export function handleRename(
    model: PreviewModel,
    path: string,
    newPath: string,
    isDir: boolean,
    setErrorMsg: (msg: ErrorMsg) => void
) {
    fireAndForget(async () => {
        try {
            let srcuri = await model.formatRemoteUri(path, globalStore.get);
            if (isDir) {
                srcuri += "/";
            }
            await model.env.rpc.FileMoveCommand(TabRpcClient, {
                srcuri,
                desturi: await model.formatRemoteUri(newPath, globalStore.get),
            });
        } catch (e) {
            const errorText = `${e}`;
            console.warn(`Rename failed: ${errorText}`);
            const errorMsg: ErrorMsg = {
                status: "Rename Failed",
                text: `${e}`,
            };
            setErrorMsg(errorMsg);
        }
        model.refreshCallback();
    });
}

export function handleFileDelete(
    model: PreviewModel,
    path: string,
    recursive: boolean,
    setErrorMsg: (msg: ErrorMsg) => void
) {
    fireAndForget(async () => {
        const formattedPath = await model.formatRemoteUri(path, globalStore.get);
        try {
            await model.env.rpc.FileDeleteCommand(TabRpcClient, {
                path: formattedPath,
                recursive,
            });
        } catch (e) {
            const errorText = `${e}`;
            console.warn(`Delete failed: ${errorText}`);
            let errorMsg: ErrorMsg;
            if (errorText.includes(recursiveError) && !recursive) {
                errorMsg = {
                    status: "Confirm Delete Directory",
                    text: "Deleting a directory requires the recursive flag. Proceed?",
                    level: "warning",
                    buttons: [
                        {
                            text: "Delete Recursively",
                            onClick: () => handleFileDelete(model, path, true, setErrorMsg),
                        },
                    ],
                };
            } else {
                errorMsg = {
                    status: "Delete Failed",
                    text: `${e}`,
                };
            }
            setErrorMsg(errorMsg);
        }
        model.refreshCallback();
    });
}

export function makeDirectoryDefaultMenuItems(model: PreviewModel): ContextMenuItem[] {
    const defaultSort = globalStore.get(model.env.getSettingsKeyAtom("preview:defaultsort")) ?? "name";
    const showHiddenFiles = globalStore.get(model.showHiddenFiles) ?? true;
    return [
        {
            label: "Directory Sort Order",
            submenu: [
                {
                    label: "Name",
                    type: "checkbox",
                    checked: defaultSort === "name",
                    click: () =>
                        fireAndForget(() =>
                            model.env.rpc.SetConfigCommand(TabRpcClient, { "preview:defaultsort": "name" })
                        ),
                },
                {
                    label: "Last Modified",
                    type: "checkbox",
                    checked: defaultSort === "modtime",
                    click: () =>
                        fireAndForget(() =>
                            model.env.rpc.SetConfigCommand(TabRpcClient, { "preview:defaultsort": "modtime" })
                        ),
                },
            ],
        },
        {
            label: "Show Hidden Files",
            submenu: [
                {
                    label: "On",
                    type: "checkbox",
                    checked: showHiddenFiles,
                    click: () => {
                        globalStore.set(model.showHiddenFiles, true);
                        fireAndForget(() =>
                            model.env.rpc.SetConfigCommand(TabRpcClient, { "preview:showhiddenfiles": true })
                        );
                    },
                },
                {
                    label: "Off",
                    type: "checkbox",
                    checked: !showHiddenFiles,
                    click: () => {
                        globalStore.set(model.showHiddenFiles, false);
                        fireAndForget(() =>
                            model.env.rpc.SetConfigCommand(TabRpcClient, { "preview:showhiddenfiles": false })
                        );
                    },
                },
            ],
        },
    ];
}

const CopyTimeoutMs = 31536000000; // one year: large copies must not be cut off by the RPC timeout

export type FileClipboardEntry = {
    uri: string;
    path: string;
    name: string;
    isDir: boolean;
};

export type FileClipboard = {
    op: "copy" | "move";
    // one or more entries; a multiple selection fills this with every picked file
    files: FileClipboardEntry[];
};

// One clipboard for every file browser block, so a file copied in one block pastes in another.
export const fileClipboardAtom = atom(null) as PrimitiveAtom<FileClipboard>;

export function setFileClipboard(model: PreviewModel, finfo: FileInfo, op: "copy" | "move") {
    setFilesClipboard(model, [finfo], op);
}

// Puts every selected file on the clipboard in one go so a paste handles them as a group.
export function setFilesClipboard(model: PreviewModel, finfos: FileInfo[], op: "copy" | "move") {
    fireAndForget(async () => {
        const files: FileClipboardEntry[] = [];
        for (const finfo of finfos) {
            const uri = await model.formatRemoteUri(finfo.path, globalStore.get);
            const name = finfo.name ?? finfo.path.split("/").pop();
            files.push({ uri, path: finfo.path, name, isDir: !!finfo.isdir });
        }
        globalStore.set(fileClipboardAtom, { op, files });
    });
}

// "report.txt" -> "report copy.txt"; used when a file is pasted into the directory it came from.
export function makeCopyName(name: string, isDir: boolean): string {
    const dot = isDir ? -1 : name.lastIndexOf(".");
    if (dot <= 0) {
        return name + " copy";
    }
    return name.slice(0, dot) + " copy" + name.slice(dot);
}

export async function copyWithOverwritePrompt(
    model: PreviewModel,
    data: CommandFileCopyData,
    setErrorMsg: (msg: ErrorMsg) => void
) {
    try {
        await model.env.rpc.FileCopyCommand(TabRpcClient, data, { timeout: data.opts.timeout });
    } catch (e) {
        console.warn("Copy failed:", e);
        const copyError = `${e}`;
        const allowRetry = copyError.includes(overwriteError) || copyError.includes(mergeError);
        if (!allowRetry) {
            setErrorMsg({ status: "Copy Failed", text: copyError, level: "error" });
        } else {
            setErrorMsg({
                status: "Confirm Overwrite File(s)",
                text: "This copy operation will overwrite an existing file. Would you like to continue?",
                level: "warning",
                buttons: [
                    {
                        text: "Delete Then Copy",
                        onClick: async () => {
                            data.opts.overwrite = true;
                            await copyWithOverwritePrompt(model, data, setErrorMsg);
                        },
                    },
                    {
                        text: "Sync",
                        onClick: async () => {
                            data.opts.merge = true;
                            await copyWithOverwritePrompt(model, data, setErrorMsg);
                        },
                    },
                ],
            });
        }
    }
    model.refreshCallback();
}

export async function pasteFileClipboard(model: PreviewModel, dirPath: string, setErrorMsg: (msg: ErrorMsg) => void) {
    const clip = globalStore.get(fileClipboardAtom);
    if (clip == null || dirPath == null) {
        return;
    }
    const destDirUri = await model.formatRemoteUri(dirPath, globalStore.get);
    if (clip.op === "move") {
        globalStore.set(fileClipboardAtom, null);
        for (const entry of clip.files) {
            const destUri = await model.formatRemoteUri(`${dirPath}/${entry.name}`, globalStore.get);
            // moving a file into the directory it already lives in is a no-op
            if (destUri === entry.uri) {
                continue;
            }
            try {
                await model.env.rpc.FileMoveCommand(TabRpcClient, {
                    srcuri: entry.isDir ? entry.uri + "/" : entry.uri,
                    desturi: destUri,
                });
            } catch (e) {
                console.warn("Move failed:", e);
                setErrorMsg({ status: "Move Failed", text: `${e}`, level: "error" });
                break;
            }
        }
        model.refreshCallback();
        return;
    }
    // into its own directory a copy needs a new name; elsewhere the directory is the destination
    for (const entry of clip.files) {
        const destUri = await model.formatRemoteUri(`${dirPath}/${entry.name}`, globalStore.get);
        const target = destUri === entry.uri
            ? await model.formatRemoteUri(`${dirPath}/${makeCopyName(entry.name, entry.isDir)}`, globalStore.get)
            : destDirUri;
        await copyWithOverwritePrompt(model, { srcuri: entry.uri, desturi: target, opts: { timeout: CopyTimeoutMs } }, setErrorMsg);
    }
}

export function makePasteMenuItem(
    model: PreviewModel,
    dirPath: string,
    setErrorMsg: (msg: ErrorMsg) => void
): ContextMenuItem {
    const clip = globalStore.get(fileClipboardAtom);
    if (clip == null || clip.files.length === 0) {
        return { label: "Paste", enabled: false };
    }
    const label = clip.files.length === 1 ? `"${clip.files[0].name}"` : `${clip.files.length} items`;
    return {
        label: clip.op === "move" ? `Move ${label} Here` : `Paste ${label}`,
        click: () => fireAndForget(() => pasteFileClipboard(model, dirPath, setErrorMsg)),
    };
}

// Deletes several paths in a row. A directory needs the recursive flag, so the first refusal
// offers to retry the whole batch recursively.
export function handleFilesDelete(
    model: PreviewModel,
    paths: string[],
    setErrorMsg: (msg: ErrorMsg) => void,
    recursive = false
) {
    fireAndForget(async () => {
        for (const path of paths) {
            const formattedPath = await model.formatRemoteUri(path, globalStore.get);
            try {
                await model.env.rpc.FileDeleteCommand(TabRpcClient, { path: formattedPath, recursive });
            } catch (e) {
                const errorText = `${e}`;
                console.warn(`Delete failed: ${errorText}`);
                if (errorText.includes(recursiveError) && !recursive) {
                    setErrorMsg({
                        status: "Confirm Delete Directory",
                        text: `Deleting ${paths.length > 1 ? "these items" : "a directory"} requires the recursive flag. Proceed?`,
                        level: "warning",
                        buttons: [
                            {
                                text: "Delete Recursively",
                                onClick: () => handleFilesDelete(model, paths, setErrorMsg, true),
                            },
                        ],
                    });
                    model.refreshCallback();
                    return;
                }
                setErrorMsg({ status: "Delete Failed", text: errorText });
                break;
            }
        }
        model.refreshCallback();
    });
}
