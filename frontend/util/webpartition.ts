// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 由 Wave 的 Web 组件和 Electron 主进程引用。
// [OUTPUT]: 提供内置 Web 的持久会话名称。
// [POS]: 将 Web 区块与 Wave 主界面及应用预览隔离。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

export const WaveWebPartition = "persist:wave-web";
