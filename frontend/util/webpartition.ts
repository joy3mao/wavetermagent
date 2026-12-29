// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 接收 Wave 标签页的持久 ID。
// [OUTPUT]: 提供浏览器目录名和独立的 Electron 会话名。
// [POS]: 主进程和 Web 区块共享同一命名规则。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

const BrowserDirectoryPattern = /^wave-web-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/;

export function browserDirectory(tabId: string): string {
    return "wave-web-" + tabId;
}

export function browserPartition(tabId: string): string {
    return "persist:" + browserDirectory(tabId);
}

export function browserDirectoryOwner(directory: string): string | undefined {
    return BrowserDirectoryPattern.exec(directory)?.[1];
}

export type BrowserSettings = {
    "web:proxymode"?: string;
    "web:proxyserver"?: string;
    "web:proxybypass"?: string;
    "web:proxypacurl"?: string;
    "web:cdpenabled"?: boolean;
    "web:cdpport"?: number;
    "web:requestheaders"?: Record<string, string>;
    "web:responseheaders"?: Record<string, string>;
};
