// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 接收本机 CDP 命令并使用专用 Web 会话的 WebContents。
// [OUTPUT]: 在运行时提供 Playwright 可连接的端点。
// [POS]: 通过 Electron Debugger 转发网页命令。管理连接与目标的生命周期。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import { app, webContents } from "electron";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { WebSocket, WebSocketServer } from "ws";

import { activateCdpTab, closeCdpTab, createCdpTab } from "./webcdp-tabs";

const Loopback = "127.0.0.1";
const ContextId = "wave-web";
type Params = Record<string, any>;
type Command = { id: number; method: string; params?: Params; sessionId?: string };
type Target = {
    id: string;
    contents: Electron.WebContents;
    clients: Set<WebCdpConnection>;
};
type Attachment = { target: Target; nativeId?: string };

class WebCdpConnection {
    private attachments = new Map<string, Attachment>();
    private pageSessions = new Map<string, string>();
    private autoAttach = false;
    private discover = false;

    constructor(
        private socket: WebSocket,
        private targets: Map<string, Target>,
        private version: Params,
        private createTarget: (url: string) => Promise<Target>
    ) {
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
        if (this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
    }

    private targetInfo(target: Target) {
        return {
            targetId: target.id,
            type: "page",
            title: target.contents.getTitle(),
            url: target.contents.getURL(),
            attached: this.pageSessions.has(target.id),
            canAccessOpener: false,
            browserContextId: ContextId,
        };
    }

    targetAdded(target: Target) {
        if (this.discover)
            this.send({ method: "Target.targetCreated", params: { targetInfo: this.targetInfo(target) } });
        if (this.autoAttach) this.attach(target);
    }

    targetChanged(target: Target) {
        if (this.discover || this.pageSessions.has(target.id)) {
            this.send({ method: "Target.targetInfoChanged", params: { targetInfo: this.targetInfo(target) } });
        }
    }

    targetRemoved(target: Target) {
        this.detach(target, false);
        if (this.discover) this.send({ method: "Target.targetDestroyed", params: { targetId: target.id } });
    }

    private attach(target: Target): string {
        const existing = this.pageSessions.get(target.id);
        if (existing != null) return existing;
        const debuggerApi = target.contents.debugger;
        if (target.clients.size === 0) {
            if (debuggerApi.isAttached()) throw new Error("This Web block is already being debugged.");
            debuggerApi.attach("1.3");
        }
        target.clients.add(this);
        const id = randomUUID();
        this.pageSessions.set(target.id, id);
        this.attachments.set(id, { target });
        this.send({
            method: "Target.attachedToTarget",
            params: { sessionId: id, targetInfo: this.targetInfo(target), waitingForDebugger: false },
        });
        return id;
    }

    private detach(target: Target, release = true) {
        const sessionId = this.pageSessions.get(target.id);
        if (sessionId == null) return;
        this.pageSessions.delete(target.id);
        for (const [id, attachment] of this.attachments) {
            if (attachment.target === target) this.attachments.delete(id);
        }
        target.clients.delete(this);
        this.send({ method: "Target.detachedFromTarget", params: { sessionId, targetId: target.id } });
        if (
            release &&
            target.clients.size === 0 &&
            !target.contents.isDestroyed() &&
            target.contents.debugger.isAttached()
        ) {
            target.contents.debugger.detach();
        }
    }

    nativeMessage(target: Target, method: string, params: Params, nativeId?: string) {
        const live = this.pageSessions.get(target.id);
        if (live == null) return;
        const child = (value: string) =>
            Array.from(this.attachments.entries()).find(
                ([, attached]) => attached.target === target && attached.nativeId === value
            )?.[0];
        const sessionId = nativeId ? child(nativeId) : live;
        if (sessionId == null) return;
        if (method === "Target.attachedToTarget") {
            const id = randomUUID();
            this.attachments.set(id, { target, nativeId: params.sessionId });
            params = { ...params, sessionId: id };
        } else if (method === "Target.detachedFromTarget") {
            const id = child(params.sessionId);
            if (id == null) return;
            this.attachments.delete(id);
            params = { ...params, sessionId: id };
        }
        this.send({ sessionId, method, params });
    }

    private async dispatch({ method, params = {}, sessionId }: Command): Promise<any> {
        if (sessionId != null) {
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
            if (method.startsWith("Browser.")) throw new Error("This CDP session only controls its Web block.");
            if (method === "Target.detachFromTarget") {
                const child = this.attachments.get(params.sessionId);
                if (child?.target !== attachment.target || child.nativeId == null)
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
            return attachment.target.contents.debugger.sendCommand(method, params, attachment.nativeId);
        }

        switch (method) {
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
                return { browserContextIds: [] };
            case "Target.setDiscoverTargets":
                if (!this.discover && params.discover) {
                    this.discover = true;
                    for (const target of this.targets.values()) {
                        this.send({ method: "Target.targetCreated", params: { targetInfo: this.targetInfo(target) } });
                    }
                }
                this.discover = !!params.discover;
                return {};
            case "Target.setAutoAttach":
                this.autoAttach = !!params.autoAttach;
                for (const target of this.targets.values()) {
                    if (this.autoAttach) this.tryAttach(target);
                    else this.detach(target);
                }
                return {};
            case "Target.attachToTarget":
                return { sessionId: this.attach(this.requireTarget(params.targetId)) };
            case "Target.detachFromTarget": {
                const attachment = this.attachments.get(params.sessionId);
                if (attachment == null || attachment.nativeId != null) throw new Error("Unknown Web block session.");
                this.detach(attachment.target);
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
            case "Storage.getCookies":
            case "Storage.setCookies":
            case "Storage.clearCookies": {
                if (params.browserContextId != null && params.browserContextId !== ContextId) {
                    throw new Error("This CDP endpoint only controls Wave Web blocks.");
                }
                const attachment = this.attachments.get(this.pageSessions.values().next().value);
                if (attachment == null) throw new Error("Open a Web block first.");
                const { browserContextId: _context, ...cookieParams } = params;
                return attachment.target.contents.debugger.sendCommand(method, cookieParams);
            }
            default:
                throw new Error("This CDP endpoint only controls Wave Web blocks.");
        }
    }

    private tryAttach(target: Target) {
        try {
            this.attach(target);
        } catch (error) {
            console.log("Could not attach CDP to Web block", error);
        }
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
        if (req.headers.host !== bridgeHost || req.headers.origin) {
            res.writeHead(403).end();
            return;
        }
        if (req.method !== "GET" || !["/json/version", "/json/version/"].includes(req.url)) {
            res.writeHead(404).end();
            return;
        }
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(info));
    });
    server.on("upgrade", (req, socket, head) => {
        if (req.headers.host !== bridgeHost || req.headers.origin || req.url !== browserPath) {
            socket.destroy();
            return;
        }
        sockets.handleUpgrade(req, socket, head, (client) => sockets.emit("connection", client));
    });
    sockets.on("connection", (socket) => {
        const connection = new WebCdpConnection(socket, targets, version, async (url) => {
            const contents = await createCdpTab(url, webSession, tabId);
            const id = contents.getOrCreateDevToolsTargetId();
            const target = targets.get(id);
            if (!target) throw new Error("Wave did not register the new browser target.");
            return target;
        });
        connections.add(connection);
        socket.once("close", () => connections.delete(connection));
    });

    function watch(contents: Electron.WebContents) {
        if (contents.isDestroyed() || contents.getType() !== "webview" || contents.session !== webSession) return;
        const id = contents.getOrCreateDevToolsTargetId();
        const target: Target = { id, contents, clients: new Set() };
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
            for (const connection of target.clients) connection.targetRemoved(target);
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
