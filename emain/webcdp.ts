// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 接收本机 CDP 命令并使用专用 Web 会话的 WebContents。
// [OUTPUT]: 提供本机 CDP 浏览器与网页连接及 HTTP 目标列表。
// [POS]: 按网页转发 CDP 命令。刷新只重载目标 WebView。输入经窗口队列转发。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import { app, webContents } from "electron";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import { WebSocket, WebSocketServer } from "ws";

import { activateCdpTab, closeCdpTab, createCdpTab, dispatchCdpInput, getCdpWindow } from "./webcdp-tabs";

const Loopback = "127.0.0.1";
const ContextId = "wave-web";
// Storage 命令省略 browserContextId 时使用默认上下文。Network 命令使用网页自身的分区。
const cookieCommands = new Map([
    ["Storage.getCookies", "Network.getAllCookies"],
    ["Storage.setCookies", "Network.setCookies"],
    ["Storage.clearCookies", "Network.clearBrowserCookies"],
]);
type Params = Record<string, any>;
type Command = { id: number; method: string; params?: Params; sessionId?: string };
type Target = {
    id: string;
    contents: Electron.WebContents;
    clients: Set<WebCdpConnection>;
    pendingCommands: number;
};
type Attachment = { target: Target; nativeId?: string; parentId?: string };

function ensureDebugger(target: Target) {
    if (target.clients.size || target.pendingCommands) return;
    const debuggerApi = target.contents.debugger;
    if (debuggerApi.isAttached()) throw new Error("This Web block is already being debugged.");
    debuggerApi.attach("1.3");
}

function releaseDebugger(target: Target) {
    if (!target.clients.size && !target.pendingCommands && !target.contents.isDestroyed() &&
        target.contents.debugger.isAttached()) {
        target.contents.debugger.detach();
    }
}

async function sendBrowserCommand(target: Target, method: string, params: Params) {
    ensureDebugger(target);
    target.pendingCommands++;
    try {
        return await target.contents.debugger.sendCommand(method, params);
    } finally {
        target.pendingCommands--;
        releaseDebugger(target);
    }
}

function needsPageFocus(method: string, params: Params) {
    switch (method) {
        case "Input.dispatchKeyEvent":
        case "Input.insertText":
        case "Input.imeSetComposition":
        case "Input.synthesizeTapGesture":
            return true;
        case "Input.dispatchMouseEvent":
            return params.type === "mousePressed";
        case "Input.dispatchTouchEvent":
            return params.type === "touchStart";
        default:
            return false;
    }
}

class WebCdpConnection {
    private attachments = new Map<string, Attachment>();
    private pageSessions = new Map<string, string>();
    private browserSessions = new Set<string>();
    private directSessionId?: string;
    private autoAttach = new Set<string | undefined>();
    private discover = new Set<string | undefined>();

    constructor(
        private socket: WebSocket,
        private targets: Map<string, Target>,
        private version: Params,
        private createTarget: (url: string) => Promise<Target>,
        directTarget?: Target
    ) {
        if (directTarget) this.directSessionId = this.attach(directTarget, undefined, false);
        socket.on("message", (data) => {
            let command: Command;
            try {
                command = JSON.parse(data.toString());
                if (typeof command?.id !== "number" || typeof command.method !== "string") throw new Error();
            } catch {
                socket.close(1002);
                return;
            }
            void this.dispatch(command).then(
                (result) => this.send({ id: command.id, sessionId: command.sessionId, result: result ?? {} }),
                (error) =>
                    this.send({
                        id: command.id,
                        sessionId: command.sessionId,
                        error: { code: -32000, message: error.message },
                    })
            );
        });
        socket.once("close", () => {
            for (const target of this.targets.values()) this.detach(target);
        });
        socket.on("error", () => socket.terminate());
    }

    private send(message: Params) {
        if (this.socket.readyState === WebSocket.OPEN) {
            if (message.sessionId === this.directSessionId) delete message.sessionId;
            this.socket.send(JSON.stringify(message));
        }
    }

    private targetInfo(target: Target) {
        return {
            targetId: target.id,
            type: "page",
            title: target.contents.getTitle(),
            url: target.contents.getURL(),
            attached: target.clients.has(this),
            canAccessOpener: false,
            browserContextId: ContextId,
        };
    }

    targetAdded(target: Target) {
        for (const sessionId of this.discover) {
            this.send({ sessionId, method: "Target.targetCreated", params: { targetInfo: this.targetInfo(target) } });
        }
        for (const sessionId of this.autoAttach) this.tryAttach(target, sessionId);
    }

    targetChanged(target: Target) {
        const scopes = new Set(this.discover);
        for (const attachment of this.attachments.values()) {
            if (attachment.target === target && !attachment.nativeId) scopes.add(attachment.parentId);
        }
        for (const sessionId of scopes) {
            this.send({ sessionId, method: "Target.targetInfoChanged", params: { targetInfo: this.targetInfo(target) } });
        }
    }

    targetRemoved(target: Target) {
        const direct = this.directSessionId && this.attachments.get(this.directSessionId)?.target === target;
        this.detach(target, false);
        if (direct) this.socket.close();
        for (const sessionId of this.discover) {
            this.send({ sessionId, method: "Target.targetDestroyed", params: { targetId: target.id } });
        }
    }

    private attach(target: Target, parentId?: string, notify = true): string {
        const existing = parentId == null ? this.pageSessions.get(target.id) : undefined;
        if (existing != null) return existing;
        ensureDebugger(target);
        target.clients.add(this);
        const id = randomUUID();
        if (parentId == null) this.pageSessions.set(target.id, id);
        this.attachments.set(id, { target, parentId });
        if (notify) {
            this.send({
                sessionId: parentId,
                method: "Target.attachedToTarget",
                params: { sessionId: id, targetInfo: this.targetInfo(target), waitingForDebugger: false },
            });
        }
        return id;
    }

    private detachSession(id: string, release = true, details?: Params) {
        const attachment = this.attachments.get(id);
        if (!attachment) return;
        const { target, parentId } = attachment;
        this.attachments.delete(id);
        if (this.pageSessions.get(target.id) === id) this.pageSessions.delete(target.id);
        for (const [childId, child] of this.attachments) {
            if (child.parentId === id) this.detachSession(childId, release);
        }
        this.send({
            sessionId: parentId,
            method: "Target.detachedFromTarget",
            params: { targetId: target.id, ...details, sessionId: id },
        });
        if (![...this.attachments.values()].some((other) => other.target === target)) {
            target.clients.delete(this);
            if (release) releaseDebugger(target);
        }
    }

    private detach(target: Target, release = true) {
        for (const [id, attachment] of this.attachments) {
            if (attachment.target === target) this.detachSession(id, release);
        }
    }

    nativeMessage(target: Target, method: string, params: Params, nativeId?: string) {
        const sessions = [...this.attachments].filter(([, attached]) =>
            attached.target === target && attached.nativeId === (nativeId || undefined)
        );
        for (const [sessionId] of sessions) {
            let eventParams = params;
            if (method === "Target.attachedToTarget") {
                const id = randomUUID();
                this.attachments.set(id, { target, nativeId: params.sessionId, parentId: sessionId });
                eventParams = { ...params, sessionId: id };
            } else if (method === "Target.detachedFromTarget") {
                const child = [...this.attachments].find(([, attached]) =>
                    attached.parentId === sessionId && attached.nativeId === params.sessionId
                );
                if (!child) continue;
                this.detachSession(child[0], true, params);
                continue;
            }
            this.send({ sessionId, method, params: eventParams });
        }
    }

    private async dispatch({ method, params = {}, sessionId }: Command): Promise<any> {
        sessionId ??= this.directSessionId;
        if (sessionId != null && !this.browserSessions.has(sessionId)) {
            const attachment = this.attachments.get(sessionId);
            if (attachment == null) throw new Error("The Web block is no longer attached.");
            if (!attachment.nativeId && method === "Page.bringToFront") {
                await activateCdpTab(attachment.target.contents);
                return {};
            }
            if (!attachment.nativeId && method === "Page.close") {
                await closeCdpTab(attachment.target.contents);
                return {};
            }
            if (method === "Page.reload") {
                if (attachment.nativeId) throw new Error("Reload requires the browser page's top-level CDP session.");
                const contents = attachment.target.contents;
                if (params.scriptToEvaluateOnLoad) {
                    throw new Error("Page.reload does not support a reload script in Wave.");
                }
                if (params.loaderId != null) {
                    const { frameTree } = await contents.debugger.sendCommand("Page.getFrameTree");
                    if (frameTree.frame.loaderId !== params.loaderId) {
                        throw new Error("Reload was discarded because the page already navigated.");
                    }
                }
                // Chromium 的 Page.reload 会刷新 GuestView 的宿主。只重载网页自身。
                if (params.ignoreCache) contents.reloadIgnoringCache();
                else contents.reload();
                return {};
            }
            if (method === "Browser.getWindowForTarget" && params.targetId == null) {
                return getCdpWindow(attachment.target.contents);
            }
            if (method.startsWith("Browser.")) throw new Error("This CDP session only controls its Web block.");
            if (method === "Target.detachFromTarget") {
                const child = this.attachments.get(params.sessionId);
                if (child?.parentId !== sessionId || child.nativeId == null)
                    throw new Error("Unknown child target.");
                params = { sessionId: child.nativeId };
            } else if (
                method.startsWith("Target.") &&
                method !== "Target.setAutoAttach" &&
                !(method === "Target.getTargetInfo" && params.targetId == null)
            ) {
                throw new Error("This CDP session only controls its Web block.");
            }
            if (params.browserContextId != null)
                throw new Error("Explicit browser context selection is not supported.");
            const contents = attachment.target.contents;
            const send = () => contents.debugger.sendCommand(cookieCommands.get(method) ?? method, params, attachment.nativeId);
            // 鼠标松开也要排队，否则会越过正在等待焦点的按下事件。
            return method.startsWith("Input.") ? dispatchCdpInput(contents, needsPageFocus(method, params), send) : send();
        }

        switch (method) {
            case "Target.attachToBrowserTarget": {
                const id = randomUUID();
                this.browserSessions.add(id);
                return { sessionId: id };
            }
            case "Browser.getWindowForTarget":
                return getCdpWindow(this.requireTarget(params.targetId).contents);
            case "Schema.getDomains":
                return sendBrowserCommand(this.requireAnyTarget(), method, params);
            case "Browser.getVersion":
                return this.version;
            case "Browser.setDownloadBehavior":
                // 每个 Web 区块沿用 Wave 的下载设置。
                return {};
            case "Target.getTargetInfo": {
                if (params.targetId == null)
                    return {
                        targetInfo: {
                            targetId: "browser",
                            type: "browser",
                            title: "",
                            url: "",
                            attached: true,
                            canAccessOpener: false,
                        },
                    };
                return { targetInfo: this.targetInfo(this.requireTarget(params.targetId)) };
            }
            case "Target.getTargets":
                return { targetInfos: Array.from(this.targets.values(), (target) => this.targetInfo(target)) };
            case "Target.getBrowserContexts":
                return { browserContextIds: [ContextId] };
            case "Target.setDiscoverTargets":
                if (!params.discover) this.discover.delete(sessionId);
                else if (!this.discover.has(sessionId)) {
                    this.discover.add(sessionId);
                    for (const target of this.targets.values()) {
                        this.send({ sessionId, method: "Target.targetCreated", params: { targetInfo: this.targetInfo(target) } });
                    }
                }
                return {};
            case "Target.setAutoAttach":
                if (params.autoAttach) {
                    this.autoAttach.add(sessionId);
                    for (const target of this.targets.values()) this.tryAttach(target, sessionId);
                } else {
                    this.autoAttach.delete(sessionId);
                    for (const [id, attachment] of this.attachments) {
                        if (attachment.parentId === sessionId && !attachment.nativeId) this.detachSession(id);
                    }
                }
                return {};
            case "Target.attachToTarget":
                return { sessionId: this.attach(this.requireTarget(params.targetId), sessionId) };
            case "Target.detachFromTarget": {
                const id = params.sessionId;
                if (sessionId == null && this.browserSessions.delete(id)) {
                    this.discover.delete(id);
                    this.autoAttach.delete(id);
                    for (const [childId, child] of this.attachments) {
                        if (child.parentId === id) this.detachSession(childId);
                    }
                    this.send({ method: "Target.detachedFromTarget", params: { sessionId: id } });
                    return {};
                }
                const attachment = this.attachments.get(id);
                if (attachment == null || attachment.parentId !== sessionId || attachment.nativeId != null) {
                    throw new Error("Unknown Web block session.");
                }
                this.detachSession(id);
                return {};
            }
            case "Target.activateTarget":
                await activateCdpTab(this.requireTarget(params.targetId).contents);
                return {};
            case "Target.closeTarget":
                await closeCdpTab(this.requireTarget(params.targetId).contents);
                return { success: true };
            case "Target.createTarget": {
                if (params.browserContextId != null && params.browserContextId !== ContextId) {
                    throw new Error("This CDP endpoint only controls Wave Web blocks.");
                }
                const target = await this.createTarget(params.url || "about:blank");
                return { targetId: target.id };
            }
            case "Network.getAllCookies":
            case "Storage.getCookies":
            case "Storage.setCookies":
            case "Storage.clearCookies": {
                if (params.browserContextId != null && params.browserContextId !== ContextId) {
                    throw new Error("This CDP endpoint only controls Wave Web blocks.");
                }
                const { browserContextId: _context, ...cookieParams } = params;
                return sendBrowserCommand(this.requireAnyTarget(), cookieCommands.get(method) ?? method, cookieParams);
            }
            default:
                throw new Error("This CDP endpoint only controls Wave Web blocks.");
        }
    }

    private tryAttach(target: Target, sessionId?: string) {
        if ([...this.attachments.values()].some((attachment) =>
            attachment.target === target && attachment.parentId === sessionId && !attachment.nativeId
        )) return;
        try {
            this.attach(target, sessionId);
        } catch (error) {
            console.log("Could not attach CDP to Web block", error);
        }
    }

    private requireAnyTarget() {
        for (const { target } of this.attachments.values()) {
            if (!target.contents.isDestroyed()) return target;
        }
        for (const target of this.targets.values()) {
            if (!target.contents.isDestroyed()) return target;
        }
        throw new Error("No live Web page is available on this CDP endpoint.");
    }

    private requireTarget(id: string) {
        const target = this.targets.get(id);
        if (target == null || target.contents.isDestroyed()) {
            throw new Error("This CDP endpoint only controls Wave Web blocks.");
        }
        return target;
    }
}

export async function startWebCdpBridge(port: number, webSession: Electron.Session, tabId: string): Promise<() => Promise<void>> {
    const browserPath = `/devtools/browser/${randomUUID()}`;
    const bridgeHost = `${Loopback}:${port}`;
    const localhostHost = `localhost:${port}`;
    const isLocalRequest = ({ headers }: IncomingMessage) => {
        const host = headers.host?.toLowerCase();
        return headers.origin == null && (host === bridgeHost || host === localhostHost);
    };
    const chromeVersion = `Chrome/${process.versions.chrome}`;
    const version = {
        protocolVersion: "1.3",
        product: chromeVersion,
        revision: "",
        userAgent: webSession.getUserAgent(),
        jsVersion: process.versions.v8,
    };
    const info = {
        Browser: chromeVersion,
        "Protocol-Version": version.protocolVersion,
        "User-Agent": version.userAgent,
        "V8-Version": version.jsVersion,
        webSocketDebuggerUrl: `ws://${bridgeHost}${browserPath}`,
    };
    const sockets = new WebSocketServer({ noServer: true });
    const connections = new Set<WebCdpConnection>();
    const targets = new Map<string, Target>();
    const watchers = new Map<Electron.WebContents, () => void>();

    const server = createServer((req, res) => {
        if (!isLocalRequest(req)) {
            res.writeHead(403).end();
            return;
        }
        const route = req.url?.replace(/\/$/, "");
        if (req.method !== "GET") {
            res.writeHead(404).end();
            return;
        }
        if (route === "/json/version") {
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(info));
        } else if (route === "/json" || route === "/json/list") {
            const pages = [...targets.values()].filter(({ contents }) => !contents.isDestroyed()).map(({ id, contents }) => ({
                id,
                type: "page",
                title: contents.getTitle(),
                url: contents.getURL(),
                webSocketDebuggerUrl: `ws://${bridgeHost}/devtools/page/${id}`,
            }));
            res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(pages));
        } else {
            res.writeHead(404).end();
        }
    });
    server.on("upgrade", (req, socket, head) => {
        const pagePrefix = "/devtools/page/";
        const target = req.url?.startsWith(pagePrefix) ? targets.get(req.url.slice(pagePrefix.length)) : undefined;
        if (!isLocalRequest(req) ||
            (req.url !== browserPath && (!target || target.contents.isDestroyed()))) {
            socket.destroy();
            return;
        }
        sockets.handleUpgrade(req, socket, head, (client) => {
            try {
                const connection = new WebCdpConnection(client, targets, version, async (url) => {
                    const contents = await createCdpTab(url, webSession, tabId);
                    const result = targets.get(contents.getOrCreateDevToolsTargetId());
                    if (!result) throw new Error("Wave did not register the new browser target.");
                    return result;
                }, target);
                connections.add(connection);
                client.once("close", () => connections.delete(connection));
            } catch (error) {
                console.log("Could not attach the CDP WebSocket", error);
                client.close(1011);
            }
        });
    });

    function watch(contents: Electron.WebContents) {
        if (contents.isDestroyed() || contents.getType() !== "webview" || contents.session !== webSession) return;
        const id = contents.getOrCreateDevToolsTargetId();
        const target: Target = { id, contents, clients: new Set(), pendingCommands: 0 };
        const debuggerApi = contents.debugger;
        const start = () => {
            if (!targets.has(id) && !contents.isDestroyed()) {
                targets.set(id, target);
                for (const connection of connections) {
                    try {
                        connection.targetAdded(target);
                    } catch (error) {
                        console.log("Could not attach CDP to new Web block", error);
                    }
                }
            }
        };
        const update = () => {
            start();
            for (const connection of connections) connection.targetChanged(target);
        };
        const message = (_event, method, params, sessionId) => {
            for (const connection of target.clients) connection.nativeMessage(target, method, params, sessionId);
        };
        const detached = () => {
            for (const connection of [...target.clients]) connection.targetRemoved(target);
        };
        const cleanup = () => {
            contents.removeListener("did-finish-load", update);
            contents.removeListener("did-navigate-in-page", update);
            contents.removeListener("page-title-updated", update);
            contents.removeListener("destroyed", cleanup);
            debuggerApi.removeListener("message", message);
            debuggerApi.removeListener("detach", detached);
            if (target.clients.size > 0 && !contents.isDestroyed() && debuggerApi.isAttached()) debuggerApi.detach();
            targets.delete(id);
            watchers.delete(contents);
            for (const connection of connections) connection.targetRemoved(target);
        };
        watchers.set(contents, cleanup);
        contents.on("did-finish-load", update);
        contents.on("did-navigate-in-page", update);
        contents.on("page-title-updated", update);
        contents.once("destroyed", cleanup);
        debuggerApi.on("message", message);
        debuggerApi.on("detach", detached);
        start();
    }

    const created = (_event: Electron.Event, contents: Electron.WebContents) => watch(contents);
    await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, Loopback, resolve);
    });
    app.on("web-contents-created", created);
    for (const contents of webContents.getAllWebContents()) watch(contents);
    return async () => {
        app.removeListener("web-contents-created", created);
        for (const cleanup of watchers.values()) cleanup();
        for (const socket of sockets.clients) socket.terminate();
        sockets.close();
        await new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeAllConnections();
        });
    };
}
