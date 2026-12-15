// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 依赖 Codex 子进程的 stderr 和 Conn 的请求与退出状态。
// [OUTPUT]: 提供有时限的 Codex 控制请求和子进程错误详情。
// [POS]: 为线程建立与回合启动保留失败原因。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

package acp

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
)

const (
	codexControlTimeout = 15 * time.Second
	codexStderrLimit    = 4096
)

type codexStderr struct {
	mu   sync.Mutex
	tail []byte
}

func (s *codexStderr) Write(data []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	size := len(data)
	if size >= codexStderrLimit {
		s.tail = append(s.tail[:0], data[size-codexStderrLimit:]...)
	} else {
		s.tail = append(s.tail, data...)
		if len(s.tail) > codexStderrLimit {
			s.tail = s.tail[len(s.tail)-codexStderrLimit:]
		}
	}
	return size, nil
}

func (s *codexStderr) message() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return strings.TrimSpace(string(stripAnsi(s.tail)))
}

func (d *codexDriver) procError(conn *Conn, message string) error {
	if conn != nil {
		select {
		case <-conn.Done():
			select {
			case <-conn.exited:
			case <-time.After(500 * time.Millisecond):
			}
		default:
		}
		if stderr, ok := conn.cmd.Stderr.(*codexStderr); ok {
			if detail := stderr.message(); detail != "" {
				return fmt.Errorf("%s: %s", message, detail)
			}
		}
	}
	return errors.New(message)
}

func (d *codexDriver) callSetup(ctx context.Context, conn *Conn, method string, params, result any) error {
	callCtx, cancel := context.WithTimeout(ctx, codexControlTimeout)
	defer cancel()
	if err := conn.Call(callCtx, method, params, result); err != nil {
		if errors.Is(err, context.DeadlineExceeded) && ctx.Err() == nil {
			return d.procError(conn, fmt.Sprintf("Codex did not answer %s within %s", method, codexControlTimeout))
		}
		select {
		case <-conn.Done():
			return d.procError(conn, fmt.Sprintf("Codex exited during %s: %v", method, err))
		default:
			return fmt.Errorf("codex %s: %w", method, err)
		}
	}
	return nil
}
