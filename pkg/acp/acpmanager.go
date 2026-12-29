// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 依赖 agentDriver 的两个实现（acpconn 的 Conn、claudedriver 的 claudeDriver）、acpfs 与 acpterminal 的 client 侧方法、wps.Broker 发布事件
// [OUTPUT]: 提供 GetManager、agentDriver 接口、Connection（Call、Notify、RespondRequest、CancelSessionRequests、TerminalOutput、LogStderr）、AcpEvent、AgentLaunchSpec
// [POS]: acp 包的会话中枢。按所属标签页关闭连接。一个 Connection 对应一个已连接的 agent；它把 session/update 转成 wps 事件，把必须由用户回答的请求（权限、elicitation）挂起并等待前端经 RespondRequest 应答。驱动的差异在这里被抹平
// [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md

package acp

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"os/exec"
	"sync"

	"github.com/google/uuid"
	"github.com/wavetermdev/waveterm/pkg/wavebase"
	"github.com/wavetermdev/waveterm/pkg/wps"
)

const (
	EventKindSessionUpdate = "session_update"
	EventKindRequest       = "request"
	EventKindPromptDone    = "prompt_done"
	EventKindStderr        = "stderr"
	EventKindClosed        = "closed"
)

// AcpEvent is published on wps.Event_AcpUpdate, scoped by connection id.
type AcpEvent struct {
	ConnId    string `json:"connid"`
	Kind      string `json:"kind"`
	SessionId string `json:"sessionid,omitempty"`
	RequestId string `json:"requestid,omitempty"`
	Method    string `json:"method,omitempty"`
	Payload   any    `json:"payload,omitempty"`
	Error     string `json:"error,omitempty"`
}

const (
	AgentKindAcp    = "acp"
	AgentKindClaude = "claude"
	AgentKindCodex  = "codex"
)

type AgentLaunchSpec struct {
	ValidateOwner func(context.Context) error
	TabId         string
	AgentId       string
	Kind          string
	Command       string
	Args          []string
	Env           map[string]string
}

type pendingClientRequest struct {
	sessionId string
	method    string
	ch        chan any
}

// agentDriver is what a Connection talks to. Conn speaks real ACP to an agent process;
// claudeDriver speaks the Claude Code CLI's stream-json protocol and presents it as ACP.
type agentDriver interface {
	Call(ctx context.Context, method string, params any, result any) error
	Notify(method string, params any) error
	Close()
	WaitForExit()
	Done() <-chan struct{}
}

// Connection is one connected agent plus the client-side state that agent needs.
type Connection struct {
	tabId        string
	ConnId       string
	AgentId      string
	driver       agentDriver
	terminals    *terminalStore
	pendLock     sync.Mutex
	pending      map[string]*pendingClientRequest
	capabilities json.RawMessage
	agentInfo    json.RawMessage
	authMethods  json.RawMessage
}

type connectionManager struct {
	lock        sync.Mutex
	conns       map[string]*Connection
	blockedTabs map[string]int
}

var defaultManager = makeConnectionManager()

func makeConnectionManager() *connectionManager {
	return &connectionManager{conns: make(map[string]*Connection), blockedTabs: make(map[string]int)}
}

func GetManager() *connectionManager {
	return defaultManager
}

func (m *connectionManager) removeConn(connId string) {
	m.lock.Lock()
	defer m.lock.Unlock()
	delete(m.conns, connId)
}

func (m *connectionManager) CloseTab(tabId string) {
	m.lock.Lock()
	var owned []*Connection
	for _, c := range m.conns {
		if c.tabId == tabId && tabId != "" {
			owned = append(owned, c)
		}
	}
	m.lock.Unlock()
	for _, c := range owned {
		c.Close()
	}
}

// PreventTabConnections closes and waits for all agents before a workspace is removed.
func (m *connectionManager) PreventTabConnections(tabIDs []string) func() {
	m.lock.Lock()
	ownedIDs := make(map[string]bool, len(tabIDs))
	for _, id := range tabIDs {
		ownedIDs[id] = true
		m.blockedTabs[id]++
	}
	var owned []*Connection
	for _, conn := range m.conns {
		if ownedIDs[conn.tabId] {
			owned = append(owned, conn)
		}
	}
	m.lock.Unlock()
	for _, conn := range owned {
		conn.Close()
	}
	for _, conn := range owned {
		conn.driver.WaitForExit()
	}
	return func() {
		m.lock.Lock()
		defer m.lock.Unlock()
		for _, id := range tabIDs {
			m.blockedTabs[id]--
			if m.blockedTabs[id] == 0 {
				delete(m.blockedTabs, id)
			}
		}
	}
}

func (m *connectionManager) GetConn(connId string) (*Connection, error) {
	m.lock.Lock()
	defer m.lock.Unlock()
	c, ok := m.conns[connId]
	if !ok {
		return nil, fmt.Errorf("acp connection not found: %s", connId)
	}
	return c, nil
}

// Connect starts the agent through the driver its kind selects, performs initialize, and registers the connection.
func (m *connectionManager) Connect(ctx context.Context, spec AgentLaunchSpec) (*Connection, error) {
	c := &Connection{
		ConnId:    uuid.NewString(),
		tabId:     spec.TabId,
		AgentId:   spec.AgentId,
		terminals: makeTerminalStore(),
		pending:   make(map[string]*pendingClientRequest),
	}
	m.lock.Lock()
	if m.blockedTabs[spec.TabId] != 0 {
		m.lock.Unlock()
		return nil, fmt.Errorf("agent tab is closing: %s", spec.TabId)
	}
	if spec.ValidateOwner != nil {
		if err := spec.ValidateOwner(ctx); err != nil {
			m.lock.Unlock()
			return nil, fmt.Errorf("agent tab unavailable: %w", err)
		}
	}
	var err error
	switch spec.Kind {
	case AgentKindClaude:
		c.driver = makeClaudeDriver(spec, c)
	case AgentKindCodex:
		c.driver = makeCodexDriver(spec, c)
	default:
		c.driver, err = c.startAcpProcess(spec)
	}
	if err != nil {
		m.lock.Unlock()
		return nil, err
	}
	m.conns[c.ConnId] = c
	m.lock.Unlock()
	go c.watchClose(m)

	var initRsp InitializeResponse
	initReq := InitializeRequest{
		ProtocolVersion: ProtocolVersion,
		ClientCapabilities: ClientCapabilities{
			Fs:          ClientFsCapabilities{ReadTextFile: true, WriteTextFile: true},
			Terminal:    true,
			Plan:        map[string]any{},
			Elicitation: map[string]any{"form": map[string]any{}, "url": map[string]any{}},
			Session:     map[string]any{"configOptions": map[string]any{"boolean": map[string]any{}}},
		},
		ClientInfo: ClientInfo{Name: "waveterm", Title: "Wave Terminal", Version: wavebase.WaveVersion},
	}
	if err := c.driver.Call(ctx, MethodInitialize, initReq, &initRsp); err != nil {
		c.driver.Close()
		return nil, fmt.Errorf("acp initialize: %w", err)
	}
	if initRsp.ProtocolVersion != ProtocolVersion {
		c.driver.Close()
		return nil, fmt.Errorf("acp agent protocol version %d not supported", initRsp.ProtocolVersion)
	}
	c.capabilities = initRsp.AgentCapabilities
	c.agentInfo = initRsp.AgentInfo
	c.authMethods = initRsp.AuthMethods
	return c, nil
}

func (c *Connection) startAcpProcess(spec AgentLaunchSpec) (agentDriver, error) {
	cmd := exec.Command(resolveCommand(spec.Command), spec.Args...)
	cmd.Env = buildEnv(spec.Env)
	stderrReader, stderrWriter := io.Pipe()
	cmd.Stderr = stderrWriter
	conn, err := MakeConn(cmd, c)
	if err != nil {
		return nil, err
	}
	go c.pumpStderr(stderrReader)
	go func() {
		<-conn.Done()
		stderrWriter.Close()
	}()
	return conn, nil
}

func (c *Connection) watchClose(manager *connectionManager) {
	<-c.driver.Done()
	c.terminals.releaseAll()
	c.failAllPending()
	c.driver.WaitForExit()
	manager.removeConn(c.ConnId)
	publishEvent(AcpEvent{ConnId: c.ConnId, Kind: EventKindClosed})
}

func (c *Connection) pumpStderr(stderr io.Reader) {
	scanner := bufio.NewScanner(stderr)
	scanner.Buffer(make([]byte, 64*1024), 1024*1024)
	for scanner.Scan() {
		c.LogStderr(scanner.Text())
	}
}

func (c *Connection) LogStderr(line string) {
	log.Printf("[acp:%s] %s\n", c.AgentId, line)
	publishEvent(AcpEvent{ConnId: c.ConnId, Kind: EventKindStderr, Payload: line})
}

func (c *Connection) Close() {
	c.driver.Close()
}

func (c *Connection) CloseAndWait() {
	c.Close()
	c.driver.WaitForExit()
}

func (c *Connection) Capabilities() json.RawMessage {
	return c.capabilities
}

func (c *Connection) AgentInfo() json.RawMessage {
	return c.agentInfo
}

func (c *Connection) AuthMethods() json.RawMessage {
	return c.authMethods
}

func (c *Connection) Call(ctx context.Context, method string, params any, result any) error {
	return c.driver.Call(ctx, method, params, result)
}

func (c *Connection) Notify(method string, params any) error {
	return c.driver.Notify(method, params)
}

// HandleNotification receives agent notifications. session/update is the only one ACP defines.
func (c *Connection) HandleNotification(method string, params json.RawMessage) {
	if method != MethodSessionUpdate {
		return
	}
	var p SessionUpdateParams
	if err := json.Unmarshal(params, &p); err != nil {
		log.Printf("acp: bad session/update: %v\n", err)
		return
	}
	publishEvent(AcpEvent{ConnId: c.ConnId, Kind: EventKindSessionUpdate, SessionId: p.SessionId, Payload: p.Update})
}

// HandleRequest serves agent-to-client requests.
func (c *Connection) HandleRequest(ctx context.Context, method string, params json.RawMessage) (any, *RpcError) {
	switch method {
	case MethodFsReadTextFile:
		return c.handleReadTextFile(params)
	case MethodFsWriteTextFile:
		return c.handleWriteTextFile(params)
	case MethodTerminalCreate:
		return c.handleTerminalCreate(params)
	case MethodTerminalOutput:
		return c.handleTerminalOutput(params)
	case MethodTerminalWaitForExit:
		return c.handleTerminalWaitForExit(ctx, params)
	case MethodTerminalKill:
		return c.handleTerminalKill(params)
	case MethodTerminalRelease:
		return c.handleTerminalRelease(params)
	case MethodSessionRequestPermission:
		return c.forwardToFrontend(ctx, method, params, cancelledPermissionResult())
	case MethodElicitationCreate:
		return c.forwardToFrontend(ctx, method, params, map[string]any{"action": "cancel"})
	}
	return nil, &RpcError{Code: ErrCodeMethodNotFound, Message: "method not supported by client: " + method}
}

// forwardToFrontend parks an agent request until the UI answers it through RespondRequest.
// A turn cancel or connection close resolves it with the fallback result.
func (c *Connection) forwardToFrontend(ctx context.Context, method string, params json.RawMessage, fallback any) (any, *RpcError) {
	var head struct {
		SessionId string `json:"sessionId"`
	}
	_ = json.Unmarshal(params, &head)
	var payload any
	_ = json.Unmarshal(params, &payload)
	reqId := uuid.NewString()
	ch := make(chan any, 1)
	c.addPendingRequest(reqId, &pendingClientRequest{sessionId: head.SessionId, method: method, ch: ch})
	publishEvent(AcpEvent{ConnId: c.ConnId, Kind: EventKindRequest, SessionId: head.SessionId, RequestId: reqId, Method: method, Payload: payload})
	select {
	case result := <-ch:
		return result, nil
	case <-ctx.Done():
		c.takePendingRequest(reqId)
		return fallback, nil
	case <-c.driver.Done():
		c.takePendingRequest(reqId)
		return fallback, nil
	}
}

func (c *Connection) RespondRequest(requestId string, result any) error {
	req := c.takePendingRequest(requestId)
	if req == nil {
		return fmt.Errorf("acp request not pending: %s", requestId)
	}
	req.ch <- result
	return nil
}

// CancelSessionRequests resolves every parked permission or elicitation of a session with its cancelled fallback.
func (c *Connection) CancelSessionRequests(sessionId string) {
	c.pendLock.Lock()
	var toResolve []*pendingClientRequest
	for id, req := range c.pending {
		if req.sessionId == sessionId {
			toResolve = append(toResolve, req)
			delete(c.pending, id)
		}
	}
	c.pendLock.Unlock()
	for _, req := range toResolve {
		if req.method == MethodSessionRequestPermission {
			req.ch <- cancelledPermissionResult()
		} else {
			req.ch <- map[string]any{"action": "cancel"}
		}
	}
}

func (c *Connection) failAllPending() {
	c.pendLock.Lock()
	all := c.pending
	c.pending = make(map[string]*pendingClientRequest)
	c.pendLock.Unlock()
	for _, req := range all {
		req.ch <- map[string]any{"action": "cancel"}
	}
}

func (c *Connection) addPendingRequest(reqId string, req *pendingClientRequest) {
	c.pendLock.Lock()
	defer c.pendLock.Unlock()
	c.pending[reqId] = req
}

func (c *Connection) takePendingRequest(reqId string) *pendingClientRequest {
	c.pendLock.Lock()
	defer c.pendLock.Unlock()
	req, ok := c.pending[reqId]
	if !ok {
		return nil
	}
	delete(c.pending, reqId)
	return req
}

func cancelledPermissionResult() map[string]any {
	return map[string]any{"outcome": map[string]any{"outcome": PermissionOutcomeCancelled}}
}

func publishEvent(ev AcpEvent) {
	wps.Broker.Publish(wps.WaveEvent{
		Event:  wps.Event_AcpUpdate,
		Scopes: []string{ev.ConnId},
		Data:   ev,
	})
}

func PublishPromptDone(connId string, sessionId string, stopReason string, errText string) {
	publishEvent(AcpEvent{ConnId: connId, Kind: EventKindPromptDone, SessionId: sessionId, Payload: stopReason, Error: errText})
}
