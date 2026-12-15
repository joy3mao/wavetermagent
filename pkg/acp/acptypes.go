// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 无包内依赖；字段名与 ACP v1 协议逐字一致，因此保留协议的 camelCase
// [OUTPUT]: 提供方法名常量、停止原因常量、错误码常量、RpcError、JSON-RPC 信封与 client 侧实现所需的请求响应结构
// [POS]: acp 包的协议词汇表。只为后端自己要解析的消息建模；其余协议对象以 json.RawMessage 透传给前端，后端不因建模不全而丢字段
// [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md

package acp

import (
	"encoding/json"
	"fmt"
)

const ProtocolVersion = 1

const (
	MethodInitialize               = "initialize"
	MethodAuthenticate             = "authenticate"
	MethodLogout                   = "logout"
	MethodSessionNew               = "session/new"
	MethodSessionLoad              = "session/load"
	MethodSessionResume            = "session/resume"
	MethodSessionClose             = "session/close"
	MethodSessionList              = "session/list"
	MethodSessionDelete            = "session/delete"
	MethodSessionPrompt            = "session/prompt"
	MethodSessionCancel            = "session/cancel"
	MethodSessionSetMode           = "session/set_mode"
	MethodSessionSetConfigOption   = "session/set_config_option"
	MethodSessionUpdate            = "session/update"
	MethodSessionRequestPermission = "session/request_permission"
	MethodFsReadTextFile           = "fs/read_text_file"
	MethodFsWriteTextFile          = "fs/write_text_file"
	MethodTerminalCreate           = "terminal/create"
	MethodTerminalOutput           = "terminal/output"
	MethodTerminalWaitForExit      = "terminal/wait_for_exit"
	MethodTerminalKill             = "terminal/kill"
	MethodTerminalRelease          = "terminal/release"
	MethodElicitationCreate        = "elicitation/create"
	MethodElicitationComplete      = "elicitation/complete"
)

const (
	StopReasonEndTurn         = "end_turn"
	StopReasonMaxTokens       = "max_tokens"
	StopReasonMaxTurnRequests = "max_turn_requests"
	StopReasonRefusal         = "refusal"
	StopReasonCancelled       = "cancelled"
)

const (
	PermissionOutcomeSelected  = "selected"
	PermissionOutcomeCancelled = "cancelled"
)

const (
	ErrCodeParse          = -32700
	ErrCodeInvalidRequest = -32600
	ErrCodeMethodNotFound = -32601
	ErrCodeInvalidParams  = -32602
	ErrCodeInternal       = -32603
	ErrCodeAuthRequired   = -32000
	ErrCodeResourceNotFnd = -32002
)

type RpcError struct {
	Code    int    `json:"code"`
	Message string `json:"message"`
	Data    any    `json:"data,omitempty"`
}

// The code stays in the text because wshrpc carries errors to the frontend as plain strings,
// and the UI needs the code to recognize auth_required.
func (e *RpcError) Error() string {
	return fmt.Sprintf("acp error %d: %s", e.Code, e.Message)
}

type rpcMessage struct {
	JSONRPC string          `json:"jsonrpc"`
	ID      json.RawMessage `json:"id,omitempty"`
	Method  string          `json:"method,omitempty"`
	Params  json.RawMessage `json:"params,omitempty"`
	Result  json.RawMessage `json:"result,omitempty"`
	Error   *RpcError       `json:"error,omitempty"`
}

type ClientFsCapabilities struct {
	ReadTextFile  bool `json:"readTextFile"`
	WriteTextFile bool `json:"writeTextFile"`
}

type ClientCapabilities struct {
	Fs          ClientFsCapabilities `json:"fs"`
	Terminal    bool                 `json:"terminal"`
	Plan        map[string]any       `json:"plan,omitempty"`
	Elicitation map[string]any       `json:"elicitation,omitempty"`
	Session     map[string]any       `json:"session,omitempty"`
}

type ClientInfo struct {
	Name    string `json:"name"`
	Title   string `json:"title,omitempty"`
	Version string `json:"version"`
}

type InitializeRequest struct {
	ProtocolVersion    int                `json:"protocolVersion"`
	ClientCapabilities ClientCapabilities `json:"clientCapabilities"`
	ClientInfo         ClientInfo         `json:"clientInfo"`
}

type InitializeResponse struct {
	ProtocolVersion   int             `json:"protocolVersion"`
	AgentCapabilities json.RawMessage `json:"agentCapabilities,omitempty"`
	AgentInfo         json.RawMessage `json:"agentInfo,omitempty"`
	AuthMethods       json.RawMessage `json:"authMethods,omitempty"`
}

type SessionNewRequest struct {
	Cwd        string `json:"cwd"`
	McpServers []any  `json:"mcpServers"`
}

type SessionNewResponse struct {
	SessionId     string          `json:"sessionId"`
	ConfigOptions json.RawMessage `json:"configOptions,omitempty"`
	Modes         json.RawMessage `json:"modes,omitempty"`
}

type SessionPromptResponse struct {
	StopReason string `json:"stopReason"`
}

type FsReadTextFileParams struct {
	SessionId string `json:"sessionId"`
	Path      string `json:"path"`
	Line      int    `json:"line,omitempty"`
	Limit     int    `json:"limit,omitempty"`
}

type FsWriteTextFileParams struct {
	SessionId string `json:"sessionId"`
	Path      string `json:"path"`
	Content   string `json:"content"`
}

type TerminalEnvVariable struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

type TerminalCreateParams struct {
	SessionId       string                `json:"sessionId"`
	Command         string                `json:"command"`
	Args            []string              `json:"args,omitempty"`
	Env             []TerminalEnvVariable `json:"env,omitempty"`
	Cwd             string                `json:"cwd,omitempty"`
	OutputByteLimit int64                 `json:"outputByteLimit,omitempty"`
}

type TerminalCreateResponse struct {
	TerminalId string `json:"terminalId"`
}

type TerminalIdParams struct {
	SessionId  string `json:"sessionId"`
	TerminalId string `json:"terminalId"`
}

type TerminalExitStatus struct {
	ExitCode *int    `json:"exitCode,omitempty"`
	Signal   *string `json:"signal,omitempty"`
}

type TerminalOutputResponse struct {
	Output     string              `json:"output"`
	Truncated  bool                `json:"truncated"`
	ExitStatus *TerminalExitStatus `json:"exitStatus,omitempty"`
}

type TerminalWaitForExitResponse struct {
	ExitCode *int    `json:"exitCode,omitempty"`
	Signal   *string `json:"signal,omitempty"`
}

type SessionIdParams struct {
	SessionId string `json:"sessionId"`
}

type SessionUpdateParams struct {
	SessionId string          `json:"sessionId"`
	Update    json.RawMessage `json:"update"`
}

type SessionCancelParams struct {
	SessionId string `json:"sessionId"`
}
