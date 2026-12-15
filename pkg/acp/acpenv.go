// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 依赖用户的登录 shell（$SHELL）与 os/exec
// [OUTPUT]: 提供 buildEnv（子进程环境）、resolveCommand（按登录 shell 的 PATH 查找可执行文件）、AgentCommand、CommandExists、AgentEnabled（启用规则）
// [POS]: acp 包的进程环境层。GUI 启动的 wavesrv 只有系统最小 PATH，nvm、Homebrew 安装的 npx 等命令不在其中；这里从登录 shell 取一次真实 PATH，agent 进程与 agent 发起的终端命令共用它
// [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md

package acp

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"
)

const (
	loginPathTimeout = 5 * time.Second
	loginPathMarker  = "__WAVE_ACP_PATH__"
)

var (
	loginPathOnce sync.Once
	loginPath     string
)

// getLoginPath returns the PATH of the user's interactive login shell, falling back to the process PATH.
// The shell runs interactively because version managers such as nvm are usually set up in the interactive rc file.
// Markers isolate the value from anything the rc files print.
func getLoginPath() string {
	loginPathOnce.Do(func() {
		loginPath = os.Getenv("PATH")
		if runtime.GOOS == "windows" {
			return
		}
		shell := os.Getenv("SHELL")
		if shell == "" {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), loginPathTimeout)
		defer cancel()
		script := `printf '%s%s%s' '` + loginPathMarker + `' "$PATH" '` + loginPathMarker + `'`
		out, err := exec.CommandContext(ctx, shell, "-i", "-l", "-c", script).Output()
		if err != nil {
			return
		}
		parts := strings.Split(string(out), loginPathMarker)
		if len(parts) >= 3 && parts[1] != "" {
			loginPath = parts[1]
		}
	})
	return loginPath
}

// resolveCommand finds a bare command name on the login PATH. A command with a directory part is returned unchanged.
func resolveCommand(command string) string {
	if strings.ContainsRune(command, filepath.Separator) || strings.Contains(command, "/") {
		return command
	}
	for _, dir := range filepath.SplitList(getLoginPath()) {
		if dir == "" {
			continue
		}
		candidate := filepath.Join(dir, command)
		if info, err := os.Stat(candidate); err == nil && !info.IsDir() && info.Mode()&0111 != 0 {
			return candidate
		}
	}
	return command
}

const (
	defaultClaudeCommand = "claude"
	defaultCodexCommand  = "codex"
)

// AgentCommand is the executable an agent config launches; the Claude Code driver defaults to `claude`,
// the Codex driver to `codex`.
func AgentCommand(kind string, command string) string {
	if command != "" {
		return command
	}
	switch kind {
	case AgentKindClaude:
		return defaultClaudeCommand
	case AgentKindCodex:
		return defaultCodexCommand
	}
	return command
}

// CommandExists reports whether an agent's executable is present: a path must be an
// executable file, a bare name must be found on the login PATH.
func CommandExists(command string) bool {
	if command == "" {
		return false
	}
	info, err := os.Stat(resolveCommand(command))
	return err == nil && !info.IsDir() && info.Mode()&0111 != 0
}

// AgentEnabled applies the enable rule. An explicit setting always wins. Left unset, an agent
// is enabled, except the native CLI drivers (Claude Code, Codex), which are enabled only when
// the CLI is installed: they are built in, so they must not appear usable on a machine that
// does not have them.
func AgentEnabled(kind string, explicit *bool, installed bool) bool {
	if explicit != nil {
		return *explicit
	}
	if kind == AgentKindClaude || kind == AgentKindCodex {
		return installed
	}
	return true
}

func buildEnv(extra map[string]string) []string {
	env := make([]string, 0, len(os.Environ())+len(extra)+1)
	for _, kv := range os.Environ() {
		if !strings.HasPrefix(kv, "PATH=") {
			env = append(env, kv)
		}
	}
	env = append(env, "PATH="+getLoginPath())
	for k, v := range extra {
		env = append(env, k+"="+v)
	}
	return env
}
