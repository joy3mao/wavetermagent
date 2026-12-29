// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 读取 Browser 代理设置及专用 Electron 会话。
// [OUTPUT]: 将浏览器自身的代理设置转换为 Electron 配置。
// [POS]: 代理设置只作用于内置 Web 会话。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import type { BrowserSettings } from "@/util/webpartition";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";

const ProxyModeDirect = "direct";
const ProxyModeFixed = "fixed";
const ProxyModePac = "pac";
const PacDataUrlPrefix = "data:application/x-ns-proxy-autoconfig;base64,";

function resolveLocalPacPath(value: string): string {
    if (value.startsWith("file://")) {
        return fileURLToPath(value);
    }
    if (value.startsWith("~/")) {
        return path.join(os.homedir(), value.slice(2));
    }
    return path.resolve(value);
}

export function getPacScript(value: string): string {
    if (/^https?:\/\//i.test(value)) {
        return value;
    }
    const script = fs.readFileSync(resolveLocalPacPath(value));
    return PacDataUrlPrefix + script.toString("base64");
}

export function getWebProxyConfig(settings?: BrowserSettings): Electron.ProxyConfig {
    const mode = settings?.["web:proxymode"];
    if (mode == ProxyModeDirect) {
        return { mode: "direct" };
    }
    if (mode == ProxyModeFixed && settings["web:proxyserver"]) {
        return {
            mode: "fixed_servers",
            proxyRules: settings["web:proxyserver"],
            proxyBypassRules: settings["web:proxybypass"],
        };
    }
    if (mode == ProxyModePac && settings["web:proxypacurl"]) {
        try {
            return { mode: "pac_script", pacScript: getPacScript(settings["web:proxypacurl"]) };
        } catch (e) {
            console.log("error loading PAC script, falling back to system proxy", e);
        }
    }
    return { mode: "system" };
}
