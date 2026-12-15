// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 依赖 createBlock 与 getApi（@/app/store/global）；依赖 RpcApi.FileInfoCommand 判断路径存在；依赖 getWebServerEndpoint 生成本地文件流地址
 * [OUTPUT]: 导出 resolveLocalPath、looksLikeFilePath、absolutizeMarkdownLinks、localFileUrl、openPathInWave、withWorkingDir、statLocalPath、listSubdirectories、completeDirInput、completionBaseDir
 * [POS]: agentpanel 的路径边界。agent 给出的 file:// URI、~ 路径、相对路径在这里统一成绝对路径；全部"点击打开文件"的入口都走 openPathInWave
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 */

import { createBlock, getApi } from "@/app/store/global";
import { RpcApi } from "@/app/store/wshclientapi";
import { TabRpcClient } from "@/app/store/wshrpcutil";
import { getWebServerEndpoint } from "@/util/endpoints";
import { formatRemoteUri } from "@/util/waveutil";

const RemoteUrlRe = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i;
const LineSuffixRe = /:\d+(?::\d+)?$/;
const PathLikeRe = /^(?:~|\.{1,2})?\/[^\s]+$|^[\w.@-]+(?:\/[\w.@-]+)+\.\w+$|^[\w@-]+\.(?:[a-z]{1,5}|[A-Z]{1,5})$/;
const MarkdownLinkDestRe = /(\]\()(<?)([^)\s>]+)/g;
const WindowsDriveRe = /^[a-zA-Z]:[\\/]/;

function stripLineSuffix(path: string): string {
    return path.replace(LineSuffixRe, "");
}

function joinPath(base: string, rel: string): string {
    const parts = base.split("/");
    for (const seg of rel.split("/")) {
        if (seg === "" || seg === ".") {
            continue;
        }
        if (seg === "..") {
            parts.pop();
            continue;
        }
        parts.push(seg);
    }
    return parts.join("/") || "/";
}

// Returns an absolute local path, or null when the reference is a remote URL.
export function resolveLocalPath(raw: string, cwd: string): string {
    if (raw == null || raw === "") {
        return null;
    }
    let path = raw.trim();
    if (path.startsWith("file://")) {
        path = decodeURIComponent(path.slice("file://".length));
        // file:///C:/dir becomes /C:/dir
        if (/^\/[a-zA-Z]:/.test(path)) {
            path = path.slice(1);
        }
        return stripLineSuffix(path);
    }
    if (WindowsDriveRe.test(path)) {
        return stripLineSuffix(path);
    }
    if (RemoteUrlRe.test(path)) {
        return null;
    }
    path = stripLineSuffix(path);
    if (path === "~" || path.startsWith("~/")) {
        return getApi().getHomeDir() + path.slice(1);
    }
    if (path.startsWith("/")) {
        return path;
    }
    return joinPath(cwd ?? getApi().getHomeDir(), path);
}

export function looksLikeFilePath(text: string): boolean {
    if (text == null || text.length > 400) {
        return false;
    }
    return PathLikeRe.test(stripLineSuffix(text.trim()));
}

// The markdown sanitizer blocks file:// and bare relative link targets and rewrites "./x" to "/x".
// Resolving local targets to absolute paths first keeps them intact; fenced code is left untouched.
export function absolutizeMarkdownLinks(markdown: string, cwd: string): string {
    const segments = markdown.split(/(```[\s\S]*?(?:```|$))/);
    return segments
        .map((segment) => {
            if (segment.startsWith("```")) {
                return segment;
            }
            return segment.replace(MarkdownLinkDestRe, (match, open, angle, dest) => {
                const resolved = resolveLocalPath(dest, cwd);
                if (resolved == null) {
                    return match;
                }
                return open + angle + encodeURI(resolved);
            });
        })
        .join("");
}

export function localFileUrl(path: string): string {
    const fileUri = formatRemoteUri(path, "local");
    return getWebServerEndpoint() + `/wave/stream-file?path=${encodeURIComponent(fileUri)}&no404=1`;
}

// A bare path would be resolved against the tab's current connection, so local paths are always sent as wsh://local URIs.
export function statLocalPath(path: string): Promise<FileInfo> {
    const uri = formatRemoteUri(path, "local");
    return RpcApi.FileInfoCommand(TabRpcClient, { info: { path: uri } }, null).catch(() => null);
}

// The names of the directories directly inside `dirPath`; empty when it cannot be listed.
// No list options are passed: the backend's `all` option means a recursive walk that returns
// files only, which is both slow and useless for finding directories.
export async function listSubdirectories(dirPath: string): Promise<string[]> {
    const uri = formatRemoteUri(dirPath, "local");
    const entries = await RpcApi.FileListCommand(TabRpcClient, { path: uri }, null).catch((e) => {
        console.warn("cannot list directory for completion", dirPath, e);
        return null;
    });
    return (entries ?? [])
        .filter((entry) => entry.isdir && entry.name !== ".." && entry.name !== ".")
        .map((entry) => entry.name);
}

export type DirCompletion = { completed: string; matches: string[] };

// Completion for a directory being typed. `input` splits at its last "/": what precedes is the
// directory to look in, what follows is the prefix. One match completes fully and adds "/" so the
// next lookup descends; several complete to their common prefix and are returned for display.
// Hidden directories take part only when the prefix itself starts with a dot.
export function completeDirInput(input: string, dirNames: string[]): DirCompletion {
    const slash = input.lastIndexOf("/");
    const base = input.slice(0, slash + 1);
    const prefix = input.slice(slash + 1);
    const visible = dirNames.filter((name) => prefix.startsWith(".") || !name.startsWith("."));
    let matches = visible.filter((name) => name.startsWith(prefix));
    if (matches.length === 0) {
        matches = visible.filter((name) => name.toLowerCase().startsWith(prefix.toLowerCase()));
    }
    matches.sort((a, b) => a.localeCompare(b));
    if (matches.length === 0) {
        return { completed: input, matches };
    }
    if (matches.length === 1) {
        return { completed: base + matches[0] + "/", matches };
    }
    let common = matches[0];
    for (const name of matches) {
        while (!name.toLowerCase().startsWith(common.toLowerCase())) {
            common = common.slice(0, -1);
        }
    }
    return { completed: common.length > prefix.length ? base + common : input, matches };
}

// The directory whose children complete `input`, as an absolute path.
export function completionBaseDir(input: string, cwd: string): string {
    const slash = input.lastIndexOf("/");
    const base = slash === -1 ? "." : input.slice(0, slash + 1);
    return resolveLocalPath(base === "/" ? "/" : base, cwd) ?? cwd;
}

// Opens a file or directory in a Wave preview block. Returns false when the path does not exist.
export async function openPathInWave(raw: string, cwd: string): Promise<boolean> {
    const path = resolveLocalPath(raw, cwd);
    if (path == null) {
        return false;
    }
    const info = await statLocalPath(path);
    if (info == null || info.notfound) {
        return false;
    }
    await createBlock({ meta: { view: "preview", file: path } });
    return true;
}

// Points a new terminal or file browser at `cwd`. A block that already names its own
// directory, file, or remote connection is returned unchanged.
export function withWorkingDir(blockDef: BlockDef, cwd: string): BlockDef {
    const meta = blockDef?.meta;
    if (cwd == null || meta == null || meta.connection) {
        return blockDef;
    }
    if (meta.view === "term" && meta.controller === "shell" && !meta["cmd:cwd"]) {
        return { ...blockDef, meta: { ...meta, "cmd:cwd": cwd } };
    }
    if (meta.view === "preview" && meta.file === "~") {
        return { ...blockDef, meta: { ...meta, file: cwd } };
    }
    return blockDef;
}
