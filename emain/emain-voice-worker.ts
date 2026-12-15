// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 接收 Electron 主进程传入的 PCM 样本、校验过的模型路径及引擎位置。
// [OUTPUT]: 返回普通话与英文的本机转写结果。中文使用简体。
// [POS]: 在独立进程加载 sherpa-onnx 和 SenseVoice。限制单次解码的录音长度。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

import { createRequire } from "node:module";
import { join } from "node:path";
import { transcribeDictation } from "./voice-transcript";

type RecognitionStream = {
    acceptWaveform(input: { samples: Float32Array; sampleRate: number }): void;
};

type SenseVoiceRuntime = {
    OfflineRecognizer: new (config: {
        modelConfig: {
            senseVoice: { model: string; language: string; useInverseTextNormalization: number };
            tokens: string;
            numThreads: number;
            provider: string;
        };
    }) => {
        createStream(): RecognitionStream;
        decode(stream: RecognitionStream): void;
        getResult(stream: RecognitionStream): { text: string; lang?: string };
    };
};

const SampleRate = 16_000;
const MaxSegmentSamples = 25 * SampleRate;
const port = process.parentPort;

port.once("message", async (event) => {
    try {
        const { pcm, model, packageRoot } = event.data;
        const runtime = createRequire(join(packageRoot, "package.json"));
        const { OfflineRecognizer } = runtime("sherpa-onnx-node") as SenseVoiceRuntime;
        const recognizers = new Map<string, InstanceType<typeof OfflineRecognizer>>();
        const sections: string[] = [];
        const waveform = Float32Array.from(new Int16Array(pcm), (sample) => sample / 32768);
        for (let offset = 0; offset < waveform.length; offset += MaxSegmentSamples) {
            const samples = waveform.subarray(offset, offset + MaxSegmentSamples);
            const text = await transcribeDictation(async (language) => {
                let recognizer = recognizers.get(language);
                if (recognizer == null) {
                    recognizer = new OfflineRecognizer({
                        modelConfig: {
                            senseVoice: {
                                model: join(model, "model.int8.onnx"),
                                language,
                                useInverseTextNormalization: 1,
                            },
                            tokens: join(model, "tokens.txt"),
                            numThreads: 4,
                            provider: "cpu",
                        },
                    });
                    recognizers.set(language, recognizer);
                }
                const stream = recognizer.createStream();
                stream.acceptWaveform({ samples, sampleRate: SampleRate });
                recognizer.decode(stream);
                const result = recognizer.getResult(stream);
                return { result: result.text, language: result.lang?.replace(/^<\|(.*)\|>$/, "$1") };
            });
            if (text) {
                sections.push(text);
            }
        }
        port.postMessage({ text: sections.join(" ") });
    } catch (error) {
        port.postMessage({ error: `本地语音转写失败：${error.message ?? error}` });
    }
});
