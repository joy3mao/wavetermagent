// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 依赖本机文件系统；依赖 acptypes 的参数结构与错误码
// [OUTPUT]: 提供 Connection 的 fs/read_text_file 与 fs/write_text_file 处理函数、sliceLines
// [POS]: acp 包的 client 文件能力。只接受绝对路径；读取支持 1 基行号偏移与行数上限，写入自动创建父目录
// [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md

package acp

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
)

func invalidParams(err error) *RpcError {
	return &RpcError{Code: ErrCodeInvalidParams, Message: err.Error()}
}

func internalError(err error) *RpcError {
	return &RpcError{Code: ErrCodeInternal, Message: err.Error()}
}

func (c *Connection) handleReadTextFile(params json.RawMessage) (any, *RpcError) {
	var p FsReadTextFileParams
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, invalidParams(err)
	}
	if !filepath.IsAbs(p.Path) {
		return nil, &RpcError{Code: ErrCodeInvalidParams, Message: "path must be absolute: " + p.Path}
	}
	data, err := os.ReadFile(p.Path)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, &RpcError{Code: ErrCodeResourceNotFnd, Message: "file not found: " + p.Path}
		}
		return nil, internalError(err)
	}
	return map[string]any{"content": sliceLines(string(data), p.Line, p.Limit)}, nil
}

// sliceLines applies ACP's 1-based line offset and line-count limit.
func sliceLines(content string, line int, limit int) string {
	if line <= 1 && limit <= 0 {
		return content
	}
	lines := strings.SplitAfter(content, "\n")
	start := 0
	if line > 1 {
		start = line - 1
	}
	if start >= len(lines) {
		return ""
	}
	end := len(lines)
	if limit > 0 && start+limit < end {
		end = start + limit
	}
	return strings.Join(lines[start:end], "")
}

func (c *Connection) handleWriteTextFile(params json.RawMessage) (any, *RpcError) {
	var p FsWriteTextFileParams
	if err := json.Unmarshal(params, &p); err != nil {
		return nil, invalidParams(err)
	}
	if !filepath.IsAbs(p.Path) {
		return nil, &RpcError{Code: ErrCodeInvalidParams, Message: "path must be absolute: " + p.Path}
	}
	if err := os.MkdirAll(filepath.Dir(p.Path), 0755); err != nil {
		return nil, internalError(err)
	}
	if err := os.WriteFile(p.Path, []byte(p.Content), 0644); err != nil {
		return nil, internalError(err)
	}
	return map[string]any{}, nil
}
