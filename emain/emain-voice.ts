// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 读取内置模型和 Wave 页面提交的 PCM 样本。
// [OUTPUT]: 准备模型缓存，提供本机转写、进度和取消 IPC。
// [POS]: 校验模型缓存后清理旧版权重。把转写交给独立进程。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import { app, ipcMain, utilityProcess, type IpcMainInvokeEvent } from "electron";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rename, rm, stat, unlink } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import VoiceModel from "../build/voice-model/model.json";
import { getBuilderWindowByWebContentsId } from "./emain-builder";
import { getWaveDataDir } from "./emain-platform";
import { getWaveTabViewByWebContentsId } from "./emain-tabview";

const MaxRecordingBytes = 120 * 16_000 * 2;
const TranscriptionTimeoutMs = 2 * 60_000;
const WorkerEntry = "dictation-worker.js";
const LegacyVoiceModel = "ggml-base-q5_1.bin";

const voiceJobs = new Map<number, { id: string; controller: AbortController }>();
let modelPromise: Promise<string> | undefined;

async function isValidModel(path: string, file: (typeof VoiceModel.files)[number]): Promise<boolean> {
    try {
        const entry = await stat(path);
        if (!entry.isFile() || entry.size !== file.bytes) {
            return false;
        }
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(path)) {
            hash.update(chunk);
        }
        return hash.digest("hex") === file.sha256;
    } catch (error) {
        if (error.code !== "ENOENT") {
            throw error;
        }
        return false;
    }
}

async function installVoiceModel(): Promise<string> {
    const cacheDirectory = join(getWaveDataDir(), "voice-models");
    const directory = join(cacheDirectory, VoiceModel.id);
    const sourceDirectory = app.isPackaged
        ? join(process.resourcesPath, "voice", "models")
        : join(app.getAppPath(), "build", "voice-model");
    await mkdir(directory, { recursive: true });
    for (const file of VoiceModel.files) {
        const destination = join(directory, file.name);
        if (!(await isValidModel(destination, file))) {
            await installModelFile(directory, sourceDirectory, file);
        }
    }
    await unlink(join(cacheDirectory, LegacyVoiceModel)).catch((error) => {
        if (error.code !== "ENOENT") {
            console.log("error removing legacy voice model", error);
        }
    });
    return directory;
}

async function installModelFile(
    directory: string,
    sourceDirectory: string,
    file: (typeof VoiceModel.files)[number]
) {
    const temporary = await mkdtemp(join(directory, "install-"));
    try {
        const pending = join(temporary, file.name);
        const source = join(sourceDirectory, file.name);
        try {
            await pipeline(createReadStream(source), createWriteStream(pending, { mode: 0o600 }));
        } catch (error) {
            if (error.code === "ENOENT") {
                throw new Error("找不到内置语音模型，请检查 Wave 安装或项目文件。");
            }
            throw error;
        }
        if (!(await isValidModel(pending, file))) {
            throw new Error("内置语音模型校验失败，请检查 Wave 安装或项目文件。");
        }
        await rename(pending, join(directory, file.name));
    } finally {
        await rm(temporary, { recursive: true, force: true });
    }
}

export function prepareVoiceModel(): Promise<string> {
    modelPromise ??= installVoiceModel().catch((error) => {
        modelPromise = undefined;
        throw error;
    });
    return modelPromise;
}

function getModel(signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
        void prepareVoiceModel().then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    });
}

function voicePackageRoot(): string {
    return app.isPackaged ? join(process.resourcesPath, "voice") : app.getAppPath();
}

function checkRuntime(packageRoot: string) {
    const runtime = createRequire(join(packageRoot, "package.json"));
    const platform = process.platform === "win32" ? "win" : process.platform;
    try {
        runtime.resolve("sherpa-onnx-node");
        runtime.resolve(`sherpa-onnx-${platform}-${process.arch}/sherpa-onnx.node`);
    } catch {
        throw new Error("此版本缺少本机语音引擎，请检查 Wave 的安装或项目依赖。");
    }
}

function runTranscription(pcm: ArrayBuffer, model: string, packageRoot: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const child = utilityProcess.fork(fileURLToPath(new URL(WorkerEntry, import.meta.url)), [], {
        serviceName: "Wave Voice Transcription",
    });
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => finish(new Error("语音转写超时，请缩短录音后重试。")), TranscriptionTimeoutMs);
        const abort = () => finish(new Error("语音转写已取消。"));
        function finish(error?: Error, text?: string) {
            clearTimeout(timeout);
            signal.removeEventListener("abort", abort);
            child.removeAllListeners();
            child.kill();
            if (error != null) {
                reject(error);
            } else {
                resolve(text ?? "");
            }
        }
        child.once("message", (result: { error?: string; text?: string }) => {
            finish(result.error ? new Error(result.error) : undefined, result.text);
        });
        child.once("exit", (code) => finish(new Error(`本地语音进程已退出（${code}）`)));
        child.once("spawn", () => child.postMessage({ pcm, model, packageRoot }));
        signal.addEventListener("abort", abort, { once: true });
    });
}

function requireWaveRenderer(event: IpcMainInvokeEvent) {
    if (
        event.senderFrame !== event.sender.mainFrame ||
        (!getWaveTabViewByWebContentsId(event.sender.id) && !getBuilderWindowByWebContentsId(event.sender.id))
    ) {
        throw new Error("语音转写仅在 Wave 的 Agent 输入框可用。");
    }
}

export function registerVoiceIpc() {
    ipcMain.handle("voice:transcribe", async (event, id: string, pcm: ArrayBuffer) => {
        requireWaveRenderer(event);
        if (
            typeof id !== "string" ||
            id.length > 64 ||
            !(pcm instanceof ArrayBuffer) ||
            pcm.byteLength === 0 ||
            pcm.byteLength > MaxRecordingBytes ||
            pcm.byteLength % 2 !== 0
        ) {
            throw new Error("录音为空或超出长度限制。");
        }
        const sender = event.sender;
        if (voiceJobs.has(sender.id)) {
            throw new Error("当前输入框已有转写任务。");
        }
        const packageRoot = voicePackageRoot();
        checkRuntime(packageRoot);
        const controller = new AbortController();
        const cancel = () => controller.abort();
        voiceJobs.set(sender.id, { id, controller });
        sender.once("destroyed", cancel);
        sender.once("render-process-gone", cancel);
        try {
            sender.send("voice:phase", id, "preparing");
            const model = await getModel(controller.signal);
            controller.signal.throwIfAborted();
            sender.send("voice:phase", id, "transcribing");
            return await runTranscription(pcm, model, packageRoot, controller.signal);
        } finally {
            sender.removeListener("destroyed", cancel);
            sender.removeListener("render-process-gone", cancel);
            voiceJobs.delete(sender.id);
        }
    });
    ipcMain.handle("voice:cancel", (event, id: string) => {
        requireWaveRenderer(event);
        const job = voiceJobs.get(event.sender.id);
        if (job?.id === id) {
            job.controller.abort();
        }
    });
}
