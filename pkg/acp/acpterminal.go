// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 依赖 os/exec 与 acpenv 的 resolveCommand、buildEnv
// [OUTPUT]: 提供 Connection 的 terminal/create、output、wait_for_exit、kill、release 处理函数与 TerminalOutput
// [POS]: acp 包的 client 终端能力。每个终端是一个带输出上限的后台命令；超限时从头部按字符边界截断；进程退出后输出保留到 release
// [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md

package acp

import (
	"context"
	"encoding/json"
	"fmt"
	"os/exec"
	"sync"
	"syscall"
	"unicode/utf8"

	"github.com/google/uuid"
)

const DefaultTerminalOutputLimit = 1024 * 1024

// terminal is one command the agent started through terminal/create.
// Output is retained after exit so the agent can still read it until terminal/release.
type terminal struct {
	lock      sync.Mutex
	cmd       *exec.Cmd
	output    []byte
	limit     int64
	truncated bool
	exited    chan struct{}
	exit      *TerminalExitStatus
}

func (t *terminal) Write(p []byte) (int, error) {
	t.lock.Lock()
	defer t.lock.Unlock()
	t.output = append(t.output, p...)
	if int64(len(t.output)) <= t.limit {
		return len(p), nil
	}
	// ACP requires truncation from the start, on a character boundary.
	cut := int64(len(t.output)) - t.limit
	for cut < int64(len(t.output)) && !utf8.RuneStart(t.output[cut]) {
		cut++
	}
	t.output = append([]byte(nil), t.output[cut:]...)
	t.truncated = true
	return len(p), nil
}

func (t *terminal) snapshot() TerminalOutputResponse {
	t.lock.Lock()
	defer t.lock.Unlock()
	return TerminalOutputResponse{Output: string(t.output), Truncated: t.truncated, ExitStatus: t.exit}
}

func (t *terminal) setExit(status *TerminalExitStatus) {
	t.lock.Lock()
	defer t.lock.Unlock()
	t.exit = status
}

func (t *terminal) getExit() *TerminalExitStatus {
	t.lock.Lock()
	defer t.lock.Unlock()
	return t.exit
}

func (t *terminal) run() {
	err := t.cmd.Wait()
	status := &TerminalExitStatus{}
	code := t.cmd.ProcessState.ExitCode()
	if ws, ok := t.cmd.ProcessState.Sys().(syscall.WaitStatus); ok && ws.Signaled() {
		sig := ws.Signal().String()
		status.Signal = &sig
	} else if err == nil || code >= 0 {
		status.ExitCode = &code
	}
	t.setExit(status)
	close(t.exited)
}

func (t *terminal) kill() {
	if t.cmd.Process == nil {
		return
	}
	select {
	case <-t.exited:
	default:
		_ = t.cmd.Process.Kill()
	}
}

type terminalStore struct {
	lock  sync.Mutex
	terms map[string]*terminal
}

func makeTerminalStore() *terminalStore {
	return &terminalStore{terms: make(map[string]*terminal)}
}

func (s *terminalStore) add(id string, t *terminal) {
	s.lock.Lock()
	defer s.lock.Unlock()
	s.terms[id] = t
}

func (s *terminalStore) get(id string) *terminal {
	s.lock.Lock()
	defer s.lock.Unlock()
	return s.terms[id]
}

func (s *terminalStore) remove(id string) *terminal {
	s.lock.Lock()
	defer s.lock.Unlock()
	t := s.terms[id]
	delete(s.terms, id)
	return t
}

func (s *terminalStore) takeAll() []*terminal {
	s.lock.Lock()
	defer s.lock.Unlock()
	var all []*terminal
	for _, t := range s.terms {
		all = append(all, t)
	}
	s.terms = make(map[string]*terminal)
	return all
}

func (s *terminalStore) releaseAll() {
	for _, t := range s.takeAll() {
		t.kill()
	}
}

func terminalNotFound(id string) *RpcError {
	return &RpcError{Code: ErrCodeResourceNotFnd, Message: "terminal not found: " + id}
}

func (c *Connection) handleTerminalCreate(params json.RawMessage) (any, *RpcError) {
	var p TerminalCreateParams
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, invalidParams(err)
	}
	if p.Command == "" {
		return nil, invalidParams(fmt.Errorf("command is required"))
	}
	limit := p.OutputByteLimit
	if limit <= 0 {
		limit = DefaultTerminalOutputLimit
	}
	cmd := exec.Command(resolveCommand(p.Command), p.Args...)
	cmd.Dir = p.Cwd
	extraEnv := make(map[string]string, len(p.Env))
	for _, ev := range p.Env {
		extraEnv[ev.Name] = ev.Value
	}
	cmd.Env = buildEnv(extraEnv)
	t := &terminal{cmd: cmd, limit: limit, exited: make(chan struct{})}
	cmd.Stdout = t
	cmd.Stderr = t
	if err := cmd.Start(); err != nil {
		return nil, internalError(fmt.Errorf("terminal start: %w", err))
	}
	id := uuid.NewString()
	c.terminals.add(id, t)
	go t.run()
	return TerminalCreateResponse{TerminalId: id}, nil
}

func (c *Connection) lookupTerminal(params json.RawMessage) (*terminal, string, *RpcError) {
	var p TerminalIdParams
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, "", invalidParams(err)
	}
	t := c.terminals.get(p.TerminalId)
	if t == nil {
		return nil, p.TerminalId, terminalNotFound(p.TerminalId)
	}
	return t, p.TerminalId, nil
}

func (c *Connection) handleTerminalOutput(params json.RawMessage) (any, *RpcError) {
	t, _, rpcErr := c.lookupTerminal(params)
	if rpcErr != nil {
		return nil, rpcErr
	}
	return t.snapshot(), nil
}

func (c *Connection) handleTerminalWaitForExit(ctx context.Context, params json.RawMessage) (any, *RpcError) {
	t, _, rpcErr := c.lookupTerminal(params)
	if rpcErr != nil {
		return nil, rpcErr
	}
	select {
	case <-t.exited:
	case <-ctx.Done():
		return nil, internalError(ctx.Err())
	case <-c.driver.Done():
		return nil, internalError(fmt.Errorf("connection closed"))
	}
	status := t.getExit()
	return TerminalWaitForExitResponse{ExitCode: status.ExitCode, Signal: status.Signal}, nil
}

func (c *Connection) handleTerminalKill(params json.RawMessage) (any, *RpcError) {
	t, _, rpcErr := c.lookupTerminal(params)
	if rpcErr != nil {
		return nil, rpcErr
	}
	t.kill()
	return map[string]any{}, nil
}

func (c *Connection) handleTerminalRelease(params json.RawMessage) (any, *RpcError) {
	var p TerminalIdParams
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, invalidParams(err)
	}
	t := c.terminals.remove(p.TerminalId)
	if t == nil {
		return nil, terminalNotFound(p.TerminalId)
	}
	t.kill()
	return map[string]any{}, nil
}

// TerminalOutput lets the UI render a terminal that a tool call embeds by id.
func (c *Connection) TerminalOutput(terminalId string) (*TerminalOutputResponse, error) {
	t := c.terminals.get(terminalId)
	if t == nil {
		return nil, fmt.Errorf("terminal not found: %s", terminalId)
	}
	snap := t.snapshot()
	return &snap, nil
}
