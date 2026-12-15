// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

//go:build !windows

// [INPUT]: 依赖 syscall 的进程组
// [OUTPUT]: 提供 setProcessGroup 与 killProcessTree
// [POS]: acp 包的进程树控制（unix）。agent 常由 npx 这类包装器启动，真正的 agent 是包装器的子进程；让 agent 自成进程组并按组发信号，包装器与 agent 一起结束
// [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md

package acp

import (
	"os/exec"
	"syscall"
)

func setProcessGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

func killProcessTree(cmd *exec.Cmd) {
	if cmd.Process == nil {
		return
	}
	_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
}
