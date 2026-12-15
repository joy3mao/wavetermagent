// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 依赖本机安装的 Codex CLI（`codex app-server`）及其 app-server 的 JSON-RPC 2.0 协议（方法名与字段取自 `codex app-server generate-json-schema` 导出的 v2 schema）；依赖 acpconn 的 Conn 作为传输层；依赖 acpenv 的 resolveCommand 与 buildEnv
// [OUTPUT]: 提供 Codex 驱动。将线程、MCP 参数与结果、审批和账户额度转换为面板事件。
// [POS]: acp 包的 Codex 原生驱动。对上是 ACP 的方法与 session/update，对下用 Conn 驱动 `codex app-server`；Connection 与前端因此不区分 Codex 与真正的 ACP agent。一个驱动独占一个 app-server 进程，按 threadId 跟踪回合并等待回合结束
// [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md

package acp

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/wavetermdev/waveterm/pkg/wavebase"
)

// Codex app-server wire methods (v2 schema). The transport is the same one-line JSON-RPC
// peer the ACP Conn already speaks, so only method names and payloads are translated here.
const (
	codexMethodInitialize    = "initialize"
	codexMethodThreadStart   = "thread/start"
	codexMethodThreadResume  = "thread/resume"
	codexMethodThreadList    = "thread/list"
	codexMethodTurnStart     = "turn/start"
	codexMethodTurnInterrupt = "turn/interrupt"
	codexNotifyTurnStarted   = "turn/started"
	codexNotifyTurnCompleted = "turn/completed"
	codexNotifyAgentMsgDelta = "item/agentMessage/delta"
	codexNotifyAgentMsgDone  = "item/completed"
	codexNotifyItemStarted   = "item/started"
	codexNotifyPlanUpdated   = "turn/plan/updated"
	codexNotifyAgentDeltaAlt = "agentMessage/delta"
	codexMethodAccountRead   = "account/read"
	codexNotifyError         = "error"
)

// A signed-out Codex app-server answers initialize and thread/start but blocks model/list until
// credentials exist, which used to leave the panel loading forever with nothing to report.
const (
	codexAccountCheckTimeout = 5 * time.Second
	codexModelListTimeout    = 10 * time.Second
	codexSignInMessage       = "Codex is not signed in. Run `codex login` in a terminal, then try again."
)

// codexDriver presents a codex app-server as an ACP agent. It holds one app-server process and
// maps ACP session operations onto Codex threads/turns.
type codexDriver struct {
	spec AgentLaunchSpec
	host driverHost
	conn *Conn
	done chan struct{}

	lastProcess      *Conn
	procLock         sync.Mutex
	sessionLock      sync.Mutex
	lock             sync.Mutex
	sessionId        string
	cwd              string
	readOnly         bool
	deleting         string
	signedIn         bool
	authChecked      bool
	models           []codexModel
	modes            []codexMode
	skills           []codexSkill
	permissionPreset string
	rateLimits       *codexRateLimits
	rateLimitVersion uint64
	selections       map[string]codexSelection
	usage            map[string]codexUsage
	turns            map[string]*codexTurn
}

type codexSelection struct {
	model  string
	effort string
	mode   string
}

type codexTurn struct {
	requestCtx     context.Context
	cancelRequests context.CancelFunc
	id             string
	cancelled      bool
	completed      chan map[string]any
}

func makeCodexDriver(spec AgentLaunchSpec, host driverHost) *codexDriver {
	return &codexDriver{
		spec: spec, host: host, done: make(chan struct{}),
		turns: make(map[string]*codexTurn), usage: make(map[string]codexUsage),
		selections: make(map[string]codexSelection),
	}
}

func (d *codexDriver) Done() <-chan struct{} {
	return d.done
}

func (d *codexDriver) WaitForExit() {
	d.procLock.Lock()
	proc := d.lastProcess
	d.procLock.Unlock()
	if proc != nil {
		proc.WaitForExit()
	}
}

func (d *codexDriver) Close() {
	d.lock.Lock()
	defer d.lock.Unlock()
	select {
	case <-d.done:
		return
	default:
	}
	close(d.done)
	if d.conn != nil {
		d.conn.Close()
	}
}

// ensureProc starts `codex app-server` once and performs the initialize handshake.
func (d *codexDriver) ensureProc(ctx context.Context, cwd string) error {
	d.procLock.Lock()
	defer d.procLock.Unlock()
	select {
	case <-d.done:
		return fmt.Errorf("Codex connection is closed")
	default:
	}
	if d.conn != nil {
		return nil
	}

	command := AgentCommand(AgentKindCodex, d.spec.Command)
	args := append([]string{"app-server"}, d.spec.Args...)
	cmd := exec.Command(resolveCommand(command), args...)
	cmd.Dir = cwd
	cmd.Env = buildEnv(d.spec.Env)
	cmd.Stderr = &codexStderr{}
	cmd.WaitDelay = 500 * time.Millisecond
	conn, err := MakeConn(cmd, d)
	if err != nil {
		return fmt.Errorf("cannot start codex app-server (%s): %w", command, err)
	}
	d.lastProcess = conn
	err = d.callSetup(ctx, conn, codexMethodInitialize, map[string]any{
		"clientInfo":   map[string]any{"name": "waveterm", "title": "Wave Terminal", "version": wavebase.WaveVersion},
		"capabilities": map[string]any{"experimentalApi": true},
	}, nil)
	if err == nil {
		err = conn.Notify("initialized", map[string]any{})
	}
	if err != nil {
		conn.Close()
		return fmt.Errorf("codex initialize (%s): %w", command, err)
	}

	d.lock.Lock()
	select {
	case <-d.done:
		d.lock.Unlock()
		conn.Close()
		return fmt.Errorf("Codex connection is closed")
	default:
		d.conn = conn
	}
	d.lock.Unlock()
	go func() {
		<-conn.Done()
		select {
		case <-d.done:
		default:
			d.host.LogStderr(d.procError(conn, "Codex app-server exited").Error())
		}
		d.Close()
	}()
	d.checkSignIn(ctx)
	return nil
}

// checkSignIn asks the app-server whether it holds an account. Only an explicit "no account and
// OpenAI auth required" answer counts as signed out; unknown answers never block the session.
func (d *codexDriver) checkSignIn(ctx context.Context) {
	d.lock.Lock()
	conn := d.conn
	d.lock.Unlock()
	if conn == nil {
		return
	}
	callCtx, cancel := context.WithTimeout(ctx, codexAccountCheckTimeout)
	defer cancel()
	var rsp struct {
		Account            map[string]any `json:"account"`
		RequiresOpenaiAuth bool           `json:"requiresOpenaiAuth"`
	}
	err := conn.Call(callCtx, codexMethodAccountRead, map[string]any{}, &rsp)
	d.lock.Lock()
	defer d.lock.Unlock()
	if err != nil {
		d.authChecked = false
		d.signedIn = false
		return
	}
	d.authChecked = true
	d.signedIn = rsp.Account != nil || !rsp.RequiresOpenaiAuth
}

func (d *codexDriver) signedInState() bool {
	d.lock.Lock()
	defer d.lock.Unlock()
	return !d.authChecked || d.signedIn
}

// signInError re-reads the account state on every attempt, so a `codex login` in another terminal
// is picked up by the next new session instead of being masked by a cached failure.
func (d *codexDriver) signInError(ctx context.Context) error {
	if d.signedInState() {
		return nil
	}
	d.checkSignIn(ctx)
	if d.signedInState() {
		return nil
	}
	return fmt.Errorf("%s", codexSignInMessage)
}

// ---------------------------------------------------------------- ACP method surface

func (d *codexDriver) Call(ctx context.Context, method string, params any, result any) error {
	raw, err := json.Marshal(params)
	if err != nil {
		return err
	}
	var p map[string]any
	_ = json.Unmarshal(raw, &p)
	rsp, err := d.dispatch(ctx, method, p)
	if err != nil {
		return err
	}
	if result == nil {
		return nil
	}
	out, err := json.Marshal(rsp)
	if err != nil {
		return err
	}
	return json.Unmarshal(out, result)
}

func (d *codexDriver) Notify(method string, params any) error {
	if method != MethodSessionCancel {
		return nil
	}
	cancel, ok := params.(SessionCancelParams)
	if !ok {
		return fmt.Errorf("invalid Codex cancellation parameters")
	}
	d.lock.Lock()
	defer d.lock.Unlock()
	turn := d.turns[cancel.SessionId]
	if turn != nil && !turn.cancelled {
		turn.cancelled = true
		turn.cancelRequests()
		if turn.id != "" {
			go d.interrupt(cancel.SessionId, turn.id)
		}
	}
	return nil
}

func (d *codexDriver) interrupt(sessionId, turnId string) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = d.conn.Call(ctx, codexMethodTurnInterrupt, map[string]any{"threadId": sessionId, "turnId": turnId}, nil)
}

func (d *codexDriver) dispatch(ctx context.Context, method string, p map[string]any) (any, error) {
	switch method {
	case MethodInitialize:
		return map[string]any{
			"protocolVersion": ProtocolVersion,
			"agentCapabilities": map[string]any{
				"loadSession":         true,
				"promptCapabilities":  map[string]any{"image": true, "embeddedContext": true},
				"sessionCapabilities": map[string]any{"list": map[string]any{}, "close": map[string]any{}, "delete": map[string]any{}},
			},
			"agentInfo": map[string]any{"name": "codex", "title": "Codex"},
		}, nil
	case MethodSessionNew:
		return d.openSession(ctx, strField(p, "cwd"))
	case "account/rateLimits/read":
		return d.readRateLimits(ctx, strField(p, "cwd"))
	case MethodSessionLoad:
		return d.loadSession(ctx, strField(p, "sessionId"), strField(p, "cwd"))
	case MethodSessionList:
		return d.listSessions(ctx, p)
	case MethodSessionPrompt:
		blocks, _ := p["prompt"].([]any)
		return d.prompt(ctx, strField(p, "sessionId"), blocks)
	case MethodSessionDelete:
		return d.deleteSession(ctx, strField(p, "sessionId"))
	case MethodSessionClose:
		return d.closeSession(ctx, strField(p, "sessionId"))
	case MethodSessionSetMode:
		return d.setMode(strField(p, "sessionId"), strField(p, "modeId"))
	case MethodSessionSetConfigOption:
		if strField(p, "configId") == codexPermissionOption {
			return d.setPermissions(ctx, strField(p, "sessionId"), strField(p, "value"))
		}
		return d.setConfigOption(strField(p, "sessionId"), strField(p, "configId"), strField(p, "value"))
	}
	return nil, &RpcError{Code: ErrCodeMethodNotFound, Message: "not supported by the Codex driver: " + method}
}

func (d *codexDriver) prompt(ctx context.Context, sessionId string, blocks []any) (any, error) {
	d.lock.Lock()
	if sessionId == "" || sessionId != d.sessionId {
		d.lock.Unlock()
		return nil, fmt.Errorf("Codex session is not active")
	}
	if d.readOnly {
		d.lock.Unlock()
		return nil, fmt.Errorf("the Codex session is open for reading; retry opening it after the other Codex process releases it")
	}
	if d.deleting == sessionId {
		d.lock.Unlock()
		return nil, fmt.Errorf("the Codex session is being deleted")
	}
	if d.turns[sessionId] != nil {
		d.lock.Unlock()
		return nil, fmt.Errorf("a Codex turn is already running")
	}
	requestCtx, cancelRequests := context.WithCancel(ctx)
	defer cancelRequests()
	turn := &codexTurn{completed: make(chan map[string]any, 1), requestCtx: requestCtx, cancelRequests: cancelRequests}
	d.turns[sessionId] = turn
	selection := d.selections[sessionId]
	cwd := d.cwd
	d.lock.Unlock()
	defer func() {
		d.lock.Lock()
		delete(d.turns, sessionId)
		d.lock.Unlock()
	}()

	method, params, err := d.promptRequest(requestCtx, sessionId, cwd, selection, blocks)
	if err != nil {
		return nil, err
	}
	if method != "" {
		var rsp struct {
			Turn struct {
				ID string `json:"id"`
			} `json:"turn"`
		}
		if err := d.callSetup(ctx, d.conn, method, params, &rsp); err != nil {
			return nil, err
		}
		d.recordTurnId(sessionId, rsp.Turn.ID)
		select {
		case completed := <-turn.completed:
			switch strField(completed, "status") {
			case "interrupted":
				return map[string]any{"stopReason": StopReasonCancelled}, nil
			case "completed":
			default:
				details, _ := completed["error"].(map[string]any)
				message := strField(details, "message")
				if message == "" {
					message = "Codex turn ended with status " + strField(completed, "status")
				}
				return nil, fmt.Errorf("%s", message)
			}
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-d.done:
			return nil, d.procError(d.conn, "Codex connection closed during turn")
		}
	}
	return map[string]any{"stopReason": StopReasonEndTurn}, nil
}

func (d *codexDriver) recordTurnId(sessionId, turnId string) {
	if turnId == "" {
		return
	}
	d.lock.Lock()
	defer d.lock.Unlock()
	if turn := d.turns[sessionId]; turn != nil && turn.id == "" {
		turn.id = turnId
		if turn.cancelled {
			go d.interrupt(sessionId, turnId)
		}
	}
}

// codexUserInput turns ACP content blocks into Codex UserInput items.
func codexUserInput(blocks []any) []any {
	input := make([]any, 0, len(blocks))
	for _, b := range blocks {
		block, ok := b.(map[string]any)
		if !ok {
			continue
		}
		var content string
		switch strField(block, "type") {
		case "text":
			content = strField(block, "text")
		case "image":
			if data := strField(block, "data"); data != "" {
				input = append(input, map[string]any{"type": "image", "url": "data:" + strField(block, "mimeType") + ";base64," + data})
			}
		case "resource_link":
			uri := strField(block, "uri")
			if uri != "" {
				path, err := url.PathUnescape(strings.TrimPrefix(uri, "file://"))
				if err != nil {
					path = uri
				}
				content = "Attached resource: " + path
			}
		case "resource":
			resource, _ := block["resource"].(map[string]any)
			if value := strField(resource, "text"); value != "" {
				content = fmt.Sprintf("Attached resource %s:\n%s", strField(resource, "uri"), value)
			}
		}
		if content != "" {
			input = append(input, map[string]any{"type": "text", "text": content})
		}
	}
	return input
}

// ---------------------------------------------------------------- Handler (codex -> ACP)

// HandleNotification translates the notifications Codex emits into ACP session/update messages.
func (d *codexDriver) HandleNotification(method string, params json.RawMessage) {
	if method == "account/rateLimits/updated" {
		d.updateRateLimits(params)
		return
	}
	var p map[string]any
	if err := json.Unmarshal(params, &p); err != nil {
		return
	}
	sessionId := strField(p, "threadId")
	if sessionId == "" {
		return
	}
	switch method {
	case "thread/settings/updated":
		settings, _ := p["threadSettings"].(map[string]any)
		cwd := strField(settings, "cwd")
		d.lock.Lock()
		changed := sessionId == d.sessionId && cwd != "" && cwd != d.cwd
		if changed {
			d.cwd = cwd
		}
		d.lock.Unlock()
		if changed {
			d.emit(sessionId, map[string]any{"sessionUpdate": "session_info_update", "cwd": cwd})
		}
	case codexNotifyTurnStarted:
		turn, _ := p["turn"].(map[string]any)
		d.recordTurnId(sessionId, strField(turn, "id"))
	case codexNotifyTurnCompleted:
		turn, _ := p["turn"].(map[string]any)
		d.lock.Lock()
		if active := d.turns[sessionId]; active != nil && (active.id == "" || active.id == strField(turn, "id")) {
			select {
			case active.completed <- turn:
			default:
			}
		}
		d.lock.Unlock()
	case "thread/tokenUsage/updated":
		d.updateUsage(sessionId, p["tokenUsage"])
	case codexNotifyAgentMsgDelta, codexNotifyAgentDeltaAlt:
		d.emitChunk(sessionId, "agent_message_chunk", strField(p, "itemId"), strField(p, "delta"))
	case "item/reasoning/summaryTextDelta", "item/reasoning/textDelta":
		d.emitChunk(sessionId, "agent_thought_chunk", strField(p, "itemId"), strField(p, "delta"))
	case codexNotifyAgentMsgDone, codexNotifyItemStarted:
		d.handleItem(sessionId, p["item"], method == codexNotifyAgentMsgDone)
	case codexNotifyPlanUpdated:
		d.emitPlan(sessionId, p)
	case codexNotifyError:
		d.handleCodexError(sessionId, p)
	}
}

// handleCodexError turns Codex's retry loop into panel output. Without this a failed turn sat
// behind a "working" spinner until the retries ran out, with no message anywhere.
func (d *codexDriver) handleCodexError(sessionId string, p map[string]any) {
	details, _ := p["error"].(map[string]any)
	message := strField(details, "message")
	if message == "" {
		message = "Codex reported an error"
	}
	if extra := strField(details, "additionalDetails"); extra != "" {
		message += " (" + extra + ")"
	}
	label := codexErrorLabel(details["codexErrorInfo"])
	retrying, _ := p["willRetry"].(bool)
	unauthorized := label == "unauthorized"
	if unauthorized {
		d.lock.Lock()
		d.authChecked = true
		d.signedIn = false
		d.lock.Unlock()
		retrying = false
	}
	notice := map[string]any{"sessionUpdate": "notice", "severity": "error", "title": message}
	if retrying {
		notice["severity"] = "warning"
	}
	if unauthorized {
		notice["description"] = codexSignInMessage
	}
	d.emit(sessionId, notice)
	if retrying {
		return
	}
	d.failTurn(sessionId, strField(p, "turnId"), message)
}

// codexErrorLabel flattens CodexErrorInfo, which is either a plain string or a single-key object.
func codexErrorLabel(info any) string {
	switch value := info.(type) {
	case string:
		return value
	case map[string]any:
		for key := range value {
			return key
		}
	}
	return ""
}

func (d *codexDriver) failTurn(sessionId, turnId, message string) {
	d.lock.Lock()
	defer d.lock.Unlock()
	active := d.turns[sessionId]
	if active == nil || (turnId != "" && active.id != "" && active.id != turnId) {
		return
	}
	select {
	case active.completed <- map[string]any{"status": "failed", "error": map[string]any{"message": message}}:
	default:
	}
}

func (d *codexDriver) handleItem(sessionId string, rawItem any, completed bool) {
	item, ok := rawItem.(map[string]any)
	if !ok {
		return
	}
	switch strField(item, "type") {
	case "contextCompaction":
		if completed {
			d.emit(sessionId, map[string]any{"sessionUpdate": "compaction_update", "status": "completed"})
		}
	case "plan":
		if completed {
			d.emit(sessionId, map[string]any{
				"sessionUpdate": "plan_update",
				"plan":          map[string]any{"type": "markdown", "content": strField(item, "text")},
			})
		}
	case "exitedReviewMode":
		if completed {
			d.emitChunk(sessionId, "agent_message_chunk", strField(item, "id"), strField(item, "review"))
		}
	case "functionCallOutput":
		id := strField(item, "id")
		d.emit(sessionId, map[string]any{
			"sessionUpdate": "tool_call_update",
			"toolCallId":    id,
			"status":        "completed",
			"content":       []any{map[string]any{"type": "content", "content": map[string]any{"type": "text", "text": strField(item, "output")}}},
		})
	case "commandExecution":
		d.emitCommandExecution(sessionId, item)
	case "fileChange":
		d.emitFileChange(sessionId, item)
	case "mcpToolCall":
		d.emitMcpTool(sessionId, item)
	}
}

func (d *codexDriver) emitCommandExecution(sessionId string, item map[string]any) {
	id := strField(item, "id")
	command := strField(item, "command")
	status := codexToolStatus(strField(item, "status"))
	d.emit(sessionId, map[string]any{
		"sessionUpdate": "tool_call",
		"toolCallId":    id,
		"title":         command,
		"kind":          "execute",
		"status":        status,
	})
	if out := strField(item, "aggregatedOutput"); out != "" {
		d.emit(sessionId, map[string]any{
			"sessionUpdate": "tool_call_update",
			"toolCallId":    id,
			"status":        status,
			"content":       []any{map[string]any{"type": "content", "content": map[string]any{"type": "text", "text": out}}},
		})
	}
}

func (d *codexDriver) emitFileChange(sessionId string, item map[string]any) {
	id := strField(item, "id")
	changes, _ := item["changes"].([]any)
	title := "Edit files"
	if len(changes) == 1 {
		if c, ok := changes[0].(map[string]any); ok {
			if path := strField(c, "path"); path != "" {
				title = path
			}
		}
	}
	d.emit(sessionId, map[string]any{
		"sessionUpdate": "tool_call",
		"toolCallId":    id,
		"title":         title,
		"kind":          "edit",
		"status":        codexToolStatus(strField(item, "status")),
	})
}

func (d *codexDriver) emitMcpTool(sessionId string, item map[string]any) {
	update := map[string]any{
		"sessionUpdate": "tool_call",
		"toolCallId":    strField(item, "id"),
		"title":         strField(item, "server") + " · " + strField(item, "tool"),
		"kind":          "other",
		"status":        codexToolStatus(strField(item, "status")),
	}
	if arguments := item["arguments"]; arguments != nil {
		update["rawInput"] = arguments
	}
	result, failure := item["result"], item["error"]
	switch {
	case result != nil && failure != nil:
		update["rawOutput"] = map[string]any{"result": result, "error": failure}
	case result != nil:
		update["rawOutput"] = result
	case failure != nil:
		update["rawOutput"] = failure
	}
	d.emit(sessionId, update)
}

func (d *codexDriver) emitPlan(sessionId string, p map[string]any) {
	entries := []any{}
	if raw, ok := p["plan"].([]any); ok {
		entries = raw
	}
	acpEntries := make([]any, 0, len(entries))
	for _, e := range entries {
		entry, ok := e.(map[string]any)
		if !ok {
			continue
		}
		status, _ := entry["status"].(string)
		acpEntries = append(acpEntries, map[string]any{
			"content":  strField(entry, "step"),
			"status":   codexPlanStatus(status),
			"priority": "medium",
		})
	}
	if len(acpEntries) == 0 {
		return
	}
	d.emit(sessionId, map[string]any{"sessionUpdate": "plan", "entries": acpEntries})
}

func (d *codexDriver) emitChunk(sessionId, kind, itemId, delta string) {
	if delta == "" {
		return
	}
	d.emit(sessionId, map[string]any{
		"sessionUpdate": kind,
		"messageId":     itemId,
		"content":       map[string]any{"type": "text", "text": delta},
	})
}

func (d *codexDriver) emit(sessionId string, update map[string]any) {
	params, err := json.Marshal(map[string]any{"sessionId": sessionId, "update": update})
	if err != nil {
		return
	}
	d.host.HandleNotification(MethodSessionUpdate, params)
}

// HandleRequest answers Codex's server->client requests. Codex surfaces approvals and elicitation
// as reverse requests; we forward approvals to the frontend as ACP permission requests.
func (d *codexDriver) HandleRequest(ctx context.Context, method string, params json.RawMessage) (any, *RpcError) {
	switch method {
	case "item/commandExecution/requestApproval", "commandExecution/requestApproval",
		"item/fileChange/requestApproval", "fileChange/requestApproval",
		"item/applyPatchApproval", "applyPatchApproval":
		return d.forwardApproval(ctx, method, params)
	case "item/tool/requestUserInput", "tool/requestUserInput":
		return d.forwardUserInput(ctx, params)
	case "mcpServer/elicitation/request":
		return d.forwardMcpElicitation(ctx, params)
	case "item/permissions/requestApproval":
		return d.forwardPermissionGrant(ctx, params)
	}
	return nil, &RpcError{Code: ErrCodeMethodNotFound, Message: "unsupported Codex client request: " + method}
}

func (d *codexDriver) forwardApproval(ctx context.Context, method string, params json.RawMessage) (any, *RpcError) {
	var p map[string]any
	_ = json.Unmarshal(params, &p)
	sessionId := strField(p, "threadId")
	fc, ok := d.host.(*Connection)
	if !ok {
		return codexApprovalResult(method, nil), nil
	}
	d.lock.Lock()
	active := sessionId != "" && sessionId == d.sessionId
	d.lock.Unlock()
	if !active {
		return codexApprovalResult(method, nil), nil
	}
	payload, _ := json.Marshal(codexPermissionPayload(sessionId, p))
	decision, rpcErr := fc.HandleRequest(ctx, MethodSessionRequestPermission, payload)
	return codexApprovalResult(method, decision), rpcErr
}

// codexPermissionPayload shapes the approval as an ACP request_permission params object.
func codexPermissionPayload(sessionId string, p map[string]any) map[string]any {
	title := "Approve"
	if cmd := strField(p, "command"); cmd != "" {
		title = cmd
	}
	return map[string]any{
		"sessionId": sessionId,
		"toolCall":  map[string]any{"toolCallId": strField(p, "itemId"), "title": title, "kind": "execute"},
		"options": []any{
			map[string]any{"optionId": "approved", "name": "Approve", "kind": "allow_once"},
			map[string]any{"optionId": "denied", "name": "Reject", "kind": "reject_once"},
		},
	}
}

// codexApprovalResult maps the frontend's ACP permission answer back to the Codex decision shape.
func codexApprovalResult(method string, decision any) map[string]any {
	approved := false
	if d, ok := decision.(map[string]any); ok {
		if outcome, ok := d["outcome"].(map[string]any); ok {
			if opt := strField(outcome, "optionId"); opt == "approved" {
				approved = true
			}
		}
	}
	switch method {
	case "item/commandExecution/requestApproval", "item/fileChange/requestApproval":
		if approved {
			return map[string]any{"decision": "accept"}
		}
		return map[string]any{"decision": "decline"}
	default:
		if approved {
			return map[string]any{"decision": "approved"}
		}
		return map[string]any{"decision": "denied"}
	}
}

// ---------------------------------------------------------------- helpers

func codexToolStatus(status string) string {
	switch status {
	case "inProgress", "in_progress", "running":
		return "in_progress"
	case "completed", "success":
		return "completed"
	case "failed", "error", "declined":
		return "failed"
	}
	return "pending"
}

func codexPlanStatus(status string) string {
	switch status {
	case "completed":
		return "completed"
	case "in_progress", "inProgress":
		return "in_progress"
	}
	return "pending"
}
