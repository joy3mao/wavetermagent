// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

//go:build windows

// [INPUT]: 依赖 os/exec
// [OUTPUT]: 提供 setProcessGroup 与 killProcessTree
// [POS]: acp 包的进程树控制（windows）。只结束直接子进程
// [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md

package acp

import "os/exec"

func setProcessGroup(cmd *exec.Cmd) {}

func killProcessTree(cmd *exec.Cmd) {
	if cmd.Process == nil {
		return
	}
	_ = cmd.Process.Kill()
}
