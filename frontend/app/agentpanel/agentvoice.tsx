// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

/**
 * [INPUT]: 使用浏览器麦克风和 Wave 的本机转写 IPC。
 * [OUTPUT]: 提供 Agent 输入框的麦克风按钮和录音状态。
 * [POS]: 从录音生成单声道 PCM。仅把转写文本交给当前草稿。
 * [PROTOCOL]: Update this header on change, then check AGENTS.md
 */

import { getApi } from "@/app/store/global";
import { cn } from "@/util/util";
import { useCallback, useEffect, useRef, useState } from "react";

const RecordingLimitMs = 115_000;
const SampleRate = 16_000;

type VoicePhase = "requesting" | "recording" | "preparing" | "transcribing";

const PhaseLabels: Record<VoicePhase, string> = {
    requesting: "等待麦克风授权…",
    recording: "正在录音 · 点击麦克风停止 · Esc 取消",
    preparing: "正在准备本地语音模型…",
    transcribing: "正在本机转写…",
};

type VoiceJob = {
    id: string;
    stream?: MediaStream;
    recorder?: MediaRecorder;
    timer?: ReturnType<typeof setTimeout>;
    submitted?: boolean;
};

function releaseCapture(job: VoiceJob) {
    clearTimeout(job.timer);
    job.stream?.getTracks().forEach((track) => track.stop());
}

async function toVoicePcm(chunks: Blob[], mimeType: string): Promise<ArrayBuffer> {
    if (chunks.length === 0) {
        throw new Error("没有录到音频，请重试。");
    }
    const decoder = new AudioContext();
    let audio: AudioBuffer;
    try {
        audio = await decoder.decodeAudioData(await new Blob(chunks, { type: mimeType }).arrayBuffer());
    } finally {
        await decoder.close();
    }
    const offline = new OfflineAudioContext(1, Math.ceil(audio.duration * SampleRate), SampleRate);
    const source = offline.createBufferSource();
    source.buffer = audio;
    source.connect(offline.destination);
    source.start();
    const samples = (await offline.startRendering()).getChannelData(0);
    const pcm = new Int16Array(samples.length);
    for (let index = 0; index < samples.length; index++) {
        const sample = Math.max(-1, Math.min(1, samples[index]));
        pcm[index] = sample < 0 ? sample * 32768 : sample * 32767;
    }
    return pcm.buffer;
}

export function insertDictation(draft: string, start: number, end: number, transcript: string) {
    const before = draft.slice(0, start);
    const after = draft.slice(end);
    const prefix = /[A-Za-z0-9]$/.test(before) && /^[A-Za-z0-9]/.test(transcript) ? " " : "";
    const suffix = /[A-Za-z0-9]$/.test(transcript) && /^[A-Za-z0-9]/.test(after) ? " " : "";
    const insertion = prefix + transcript + suffix;
    return { text: before + insertion + after, cursor: before.length + insertion.length };
}

function voiceError(error: unknown): string {
    if (!(error instanceof Error)) {
        return String(error);
    }
    if (error.name === "NotAllowedError") {
        return "未获麦克风权限，请在系统的隐私设置中允许 Wave 使用麦克风。";
    }
    if (error.name === "NotFoundError") {
        return "找不到麦克风，请连接输入设备后重试。";
    }
    return error.message.replace(/^Error invoking remote method 'voice:transcribe': Error: /, "");
}

export function AgentVoice({
    disabled,
    scope,
    onTranscript,
}: {
    disabled: boolean;
    scope: string;
    onTranscript: (text: string) => void;
}) {
    const api = getApi();
    const jobRef = useRef<VoiceJob>(null);
    const transcriptRef = useRef(onTranscript);
    transcriptRef.current = onTranscript;
    const [phase, setPhase] = useState<VoicePhase>(null);
    const [error, setError] = useState<string>(null);

    const cancel = useCallback(() => {
        const job = jobRef.current;
        jobRef.current = null;
        if (job != null) {
            if (job.recorder?.state === "recording") {
                job.recorder.stop();
            }
            releaseCapture(job);
            if (job.submitted) {
                void api?.cancelVoice?.(job.id).catch(() => {});
            }
        }
        setPhase(null);
    }, [api]);

    useEffect(() => {
        setError(null);
        return cancel;
    }, [cancel, disabled, scope]);

    useEffect(
        () =>
            api?.onVoicePhase?.((id, phase) => {
                if (jobRef.current?.id === id) {
                    setPhase(phase);
                }
            }),
        [api]
    );

    useEffect(() => {
        if (phase == null) {
            return;
        }
        const onKey = (event: KeyboardEvent) => {
            if (event.key === "Escape" && !event.isComposing) {
                event.preventDefault();
                event.stopPropagation();
                cancel();
            }
        };
        window.addEventListener("keydown", onKey, true);
        return () => window.removeEventListener("keydown", onKey, true);
    }, [cancel, phase]);

    async function transcribe(job: VoiceJob, chunks: Blob[], mimeType: string) {
        releaseCapture(job);
        if (jobRef.current !== job) {
            return;
        }
        setPhase("preparing");
        try {
            const pcm = await toVoicePcm(chunks, mimeType);
            if (jobRef.current !== job) {
                return;
            }
            job.submitted = true;
            const text = await api.transcribeVoice(job.id, pcm);
            if (jobRef.current === job) {
                if (text === "") {
                    setError("没有识别到普通话或英文，请重试。");
                } else {
                    transcriptRef.current(text);
                }
            }
        } catch (error) {
            if (jobRef.current === job) {
                setError(voiceError(error));
            }
        } finally {
            if (jobRef.current === job) {
                jobRef.current = null;
                setPhase(null);
            }
        }
    }

    async function start() {
        if (jobRef.current != null) {
            return;
        }
        const job: VoiceJob = { id: crypto.randomUUID() };
        jobRef.current = job;
        setError(null);
        setPhase("requesting");
        try {
            job.stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
            if (jobRef.current !== job) {
                releaseCapture(job);
                return;
            }
            const recorder = new MediaRecorder(job.stream);
            job.recorder = recorder;
            const chunks: Blob[] = [];
            recorder.ondataavailable = (event) => {
                if (event.data.size > 0) {
                    chunks.push(event.data);
                }
            };
            recorder.onstop = () => void transcribe(job, chunks, recorder.mimeType);
            recorder.onerror = () => {
                if (jobRef.current === job) {
                    setError("录音失败，请检查麦克风后重试。");
                    cancel();
                }
            };
            recorder.start();
            setPhase("recording");
            job.timer = setTimeout(() => {
                if (recorder.state === "recording") {
                    recorder.stop();
                }
            }, RecordingLimitMs);
        } catch (error) {
            if (jobRef.current === job) {
                setError(voiceError(error));
                cancel();
            }
        }
    }

    if (!api?.transcribeVoice || !navigator.mediaDevices?.getUserMedia) {
        return null;
    }
    const recording = phase === "recording";
    const working = phase != null && !recording;
    const label = recording ? "停止录音" : working ? "取消语音转写" : "本地语音输入";
    return (
        <div className="relative flex shrink-0">
            {(phase || error) && (
                <div
                    role={error ? "alert" : "status"}
                    className={cn(
                        "absolute bottom-8 right-0 z-20 flex w-52 items-start gap-1 rounded border bg-zinc-900 p-2 text-[11px] shadow-lg",
                        error ? "border-red-700 text-red-300" : "border-zinc-600 text-secondary"
                    )}
                >
                    <span className="flex-1">{error ?? PhaseLabels[phase]}</span>
                    {error && (
                        <button
                            type="button"
                            className="text-inherit"
                            aria-label="关闭提示"
                            onClick={() => setError(null)}
                        >
                            <i className="fa-solid fa-xmark" aria-hidden="true" />
                        </button>
                    )}
                </div>
            )}
            <button
                type="button"
                title={label}
                aria-label={label}
                aria-pressed={recording}
                disabled={disabled}
                className={cn(
                    "flex size-6 items-center justify-center rounded border-0 bg-transparent",
                    recording ? "text-red-400 hover:bg-red-500/10" : "text-gray-400 hover:text-accent",
                    disabled ? "opacity-40" : "cursor-pointer"
                )}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                    if (recording) {
                        const recorder = jobRef.current?.recorder;
                        if (recorder?.state === "recording") {
                            recorder.stop();
                        }
                    } else if (working) {
                        cancel();
                    } else {
                        void start();
                    }
                }}
            >
                <i
                    className={cn(
                        "fa-solid text-sm",
                        recording ? "fa-stop" : working ? "fa-spinner fa-spin" : "fa-microphone"
                    )}
                    aria-hidden="true"
                />
            </button>
        </div>
    );
}
