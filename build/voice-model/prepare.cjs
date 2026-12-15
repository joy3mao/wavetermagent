// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 使用 model.json 固定的模型版本和校验值。
// [OUTPUT]: 为开发和打包准备语音模型文件。
// [POS]: 下载缺失的模型数据。校验通过后替换目标文件。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

const { execFile } = require("node:child_process");
const { createHash } = require("node:crypto");
const { createReadStream } = require("node:fs");
const { mkdtemp, rename, rm, stat } = require("node:fs/promises");
const { join } = require("node:path");
const { promisify } = require("node:util");
const model = require("./model.json");

const download = promisify(execFile);

async function isValid(path, file) {
    const entry = await stat(path).catch((error) => {
        if (error.code !== "ENOENT") throw error;
    });
    if (!entry?.isFile() || entry.size !== file.bytes) return false;
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    return hash.digest("hex") === file.sha256;
}

async function prepareVoiceAssets() {
    for (const file of model.files) {
        const destination = join(__dirname, file.name);
        if (await isValid(destination, file)) continue;
        const temporary = await mkdtemp(join(__dirname, "download-"));
        try {
            const pending = join(temporary, file.name);
            await download("curl", [
                "--fail", "--silent", "--show-error", "--location", "--retry", "2", "--retry-all-errors",
                "--connect-timeout", "15", "--max-time", "1200", "--output", pending,
                `${model.source}/${file.name}`,
            ]);
            if (!(await isValid(pending, file))) throw new Error(`Invalid voice model file: ${file.name}`);
            await rename(pending, destination);
        } finally {
            await rm(temporary, { recursive: true, force: true });
        }
    }
}

module.exports = prepareVoiceAssets;
if (require.main === module) {
    prepareVoiceAssets().catch((error) => {
        console.error(error.message);
        process.exitCode = 1;
    });
}
