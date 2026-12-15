// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 依赖本机安装的 Claude Code CLI 及其 stream-json 控制协议（字段取自官方 SDK 的类型定义）；依赖 claudetranslate 的翻译函数；依赖 acpenv 的 resolveCommand 与 buildEnv
// [OUTPUT]: 提供 makeClaudeDriver，一个 agentDriver 实现
// [POS]: acp 包的 Claude 原生驱动。对上实现 ACP 的方法并发出 session/update，对下驱动 `claude` 子进程；Connection 与前端因此不区分 Claude 与真正的 ACP agent。一个驱动同一时刻持有一个会话进程。模型、思考强度以 ACP 配置项呈现，上下文用量以 usage_update 呈现
// [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md

package acp

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"
)

const (
	claudeInitTimeout    = 60 * time.Second
	claudeControlTimeout = 30 * time.Second
	claudeEntrypoint     = "waveterm"
	claudeModelOptionId  = "model"
	claudeEffortOptionId = "effort"
	claudeDefaultValue   = "default"
)

const claudeAutoModeId = "auto"

// In the order Claude Code itself cycles through them.
var claudeModes = []any{
	map[string]any{"id": "default", "name": "Ask", "description": "Ask before each tool"},
	map[string]any{"id": "acceptEdits", "name": "Accept Edits", "description": "Edit files without asking"},
	map[string]any{"id": "plan", "name": "Plan", "description": "Plan only, no changes"},
	map[string]any{"id": claudeAutoModeId, "name": "Auto", "description": "Claude reviews each action"},
	map[string]any{"id": "bypassPermissions", "name": "Bypass Permissions", "description": "Never ask"},
}

var claudeEffortNames = map[string]string{
	"low": "Low", "medium": "Medium", "high": "High", "xhigh": "Extra High", "max": "Max",
}

// driverHost is the Connection as seen by a driver that is not a JSON-RPC peer.
type driverHost interface {
	Handler
	LogStderr(line string)
}

type claudeModel struct {
	value        string
	name         string
	description  string
	effortLevels []string
	autoMode     bool
}

type claudeControlReply struct {
	response map[string]any
	err      error
}

type claudeTurnResult struct {
	stopReason string
	err        error
}

// claudeProc is one running `claude` process, which serves one session.
type claudeProc struct {
	cmd       *exec.Cmd
	stdin     io.WriteCloser
	writeLock sync.Mutex
	exited    chan struct{}
	nextReq   atomic.Int64

	lock            sync.Mutex
	pending         map[string]chan claudeControlReply
	turn            chan claudeTurnResult
	cancelRequested bool
	toolNames       map[string]string
	streamedMsgs    map[string]bool
	curMsgId        string
	contextUsed     float64
}

type claudeDriver struct {
	launchLock  sync.Mutex
	lastProcess *claudeProc
	spec        AgentLaunchSpec
	host        driverHost
	done        chan struct{}
	closeOnce   sync.Once

	lock       sync.Mutex
	proc       *claudeProc
	sessionId  string
	cwd        string
	mode       string
	model      string
	effort     string
	models     []claudeModel
	rateLimits claudeRateLimits
}

func makeClaudeDriver(spec AgentLaunchSpec, host driverHost) *claudeDriver {
	return &claudeDriver{spec: spec, host: host, done: make(chan struct{}), mode: "default", effort: claudeDefaultValue}
}

func (d *claudeDriver) Done() <-chan struct{} {
	return d.done
}

func (d *claudeDriver) WaitForExit() {
	d.launchLock.Lock()
	proc := d.lastProcess
	d.launchLock.Unlock()
	if proc != nil {
		<-proc.exited
	}
}

func (d *claudeDriver) Close() {
	d.closeOnce.Do(func() {
		d.launchLock.Lock()
		defer d.launchLock.Unlock()
		close(d.done)
		d.stopProc()
	})
}

func (d *claudeDriver) getProc() *claudeProc {
	d.lock.Lock()
	defer d.lock.Unlock()
	return d.proc
}

func (d *claudeDriver) setSession(proc *claudeProc, sessionId string, cwd string) {
	d.lock.Lock()
	defer d.lock.Unlock()
	d.proc = proc
	d.sessionId = sessionId
	d.cwd = cwd
}

func (d *claudeDriver) getSession() (string, string) {
	d.lock.Lock()
	defer d.lock.Unlock()
	return d.sessionId, d.cwd
}

func (d *claudeDriver) stopProc() {
	d.lock.Lock()
	proc := d.proc
	d.proc = nil
	d.lock.Unlock()
	if proc == nil {
		return
	}
	proc.stdin.Close()
	go func() {
		select {
		case <-proc.exited:
		case <-time.After(2 * time.Second):
			killProcessTree(proc.cmd)
		}
	}()
}

func (p *claudeProc) alive() bool {
	select {
	case <-p.exited:
		return false
	default:
		return true
	}
}

// ---------------------------------------------------------------- ACP method surface

func (d *claudeDriver) Call(ctx context.Context, method string, params any, result any) error {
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

func (d *claudeDriver) Notify(method string, params any) error {
	if method != MethodSessionCancel {
		return nil
	}
	proc := d.getProc()
	if proc == nil || !proc.alive() {
		return nil
	}
	proc.markCancelRequested()
	go func() {
		_, _ = proc.control(context.Background(), map[string]any{"subtype": "interrupt"}, claudeControlTimeout)
	}()
	return nil
}

func (d *claudeDriver) dispatch(ctx context.Context, method string, p map[string]any) (any, error) {
	switch method {
	case MethodInitialize:
		return map[string]any{
			"protocolVersion": ProtocolVersion,
			"agentCapabilities": map[string]any{
				"loadSession":         true,
				"promptCapabilities":  map[string]any{"image": true, "embeddedContext": true},
				"sessionCapabilities": map[string]any{"list": map[string]any{}, "close": map[string]any{}, "delete": map[string]any{}},
			},
			"agentInfo": map[string]any{"name": "claude-code", "title": "Claude Code"},
		}, nil
	case MethodSessionNew:
		sessionId := uuid.NewString()
		return d.openSession(ctx, sessionId, strField(p, "cwd"), "--session-id="+sessionId)
	case "account/rateLimits/read":
		return d.readClaudeRateLimits(ctx)
	case MethodSessionLoad:
		return d.loadSession(ctx, strField(p, "sessionId"), strField(p, "cwd"))
	case MethodSessionList:
		return map[string]any{"sessions": claudeListSessions(strField(p, "cwd"))}, nil
	case MethodSessionPrompt:
		blocks, _ := p["prompt"].([]any)
		return d.prompt(ctx, blocks)
	case MethodSessionSetMode:
		return d.setMode(ctx, strField(p, "modeId"))
	case MethodSessionSetConfigOption:
		return d.setConfigOption(ctx, strField(p, "configId"), strField(p, "value"))
	case MethodSessionClose:
		d.stopProc()
		return map[string]any{}, nil
	case MethodSessionDelete:
		return d.deleteSession(strField(p, "sessionId"))
	}
	return nil, &RpcError{Code: ErrCodeMethodNotFound, Message: "not supported by the Claude Code driver: " + method}
}

func (d *claudeDriver) sessionState() map[string]any {
	d.lock.Lock()
	defer d.lock.Unlock()
	state := map[string]any{
		"sessionId": d.sessionId,
		"cwd":       d.cwd,
		"modes":     map[string]any{"currentModeId": d.mode, "availableModes": d.modesLocked()},
	}
	if options := d.configOptionsLocked(); len(options) > 0 {
		state["configOptions"] = options
	}
	return state
}

// modesLocked leaves Auto out only when the CLI reported its models and none of them supports it.
// Auto stays listed when it is the mode already in effect, so the selector can show the current mode.
func (d *claudeDriver) modesLocked() []any {
	autoAvailable := len(d.models) == 0 || d.mode == claudeAutoModeId
	for _, m := range d.models {
		autoAvailable = autoAvailable || m.autoMode
	}
	if autoAvailable {
		return claudeModes
	}
	var modes []any
	for _, mode := range claudeModes {
		if mode.(map[string]any)["id"] != claudeAutoModeId {
			modes = append(modes, mode)
		}
	}
	return modes
}

func (d *claudeDriver) currentModelLocked() *claudeModel {
	for i := range d.models {
		if d.models[i].value == d.model {
			return &d.models[i]
		}
	}
	return nil
}

// configOptionsLocked builds the model option and, when the current model has effort levels, the thinking option.
// The thinking option depends on the model, so both are always rebuilt and returned together.
func (d *claudeDriver) configOptionsLocked() []any {
	if len(d.models) == 0 {
		return nil
	}
	modelChoices := make([]any, 0, len(d.models))
	for _, m := range d.models {
		modelChoices = append(modelChoices, map[string]any{"value": m.value, "name": m.name, "description": m.description})
	}
	options := []any{map[string]any{
		"id": claudeModelOptionId, "name": "Model", "category": "model", "type": "select",
		"currentValue": d.model, "options": modelChoices,
	}}
	current := d.currentModelLocked()
	if current == nil || len(current.effortLevels) == 0 {
		return options
	}
	effortChoices := []any{map[string]any{"value": claudeDefaultValue, "name": "Default"}}
	for _, level := range current.effortLevels {
		name := claudeEffortNames[level]
		if name == "" {
			name = level
		}
		effortChoices = append(effortChoices, map[string]any{"value": level, "name": name})
	}
	return append(options, map[string]any{
		"id": claudeEffortOptionId, "name": "Thinking", "category": "thought_level", "type": "select",
		"currentValue": d.effort, "options": effortChoices,
	})
}

func (d *claudeDriver) openSession(ctx context.Context, sessionId string, cwd string, sessionArg string) (any, error) {
	d.launchLock.Lock()
	select {
	case <-d.done:
		d.launchLock.Unlock()
		return nil, fmt.Errorf("Claude connection is closed")
	default:
	}
	d.stopProc()
	proc, err := d.startProc(cwd, sessionArg)
	if err != nil {
		d.launchLock.Unlock()
		return nil, err
	}
	d.lastProcess = proc
	d.setSession(proc, sessionId, cwd)
	d.launchLock.Unlock()
	initRsp, err := proc.control(ctx, map[string]any{"subtype": "initialize", "hooks": nil}, claudeInitTimeout)
	if err != nil {
		d.stopProc()
		return nil, fmt.Errorf("claude initialize: %w", err)
	}
	d.adoptInitResponse(initRsp)
	return d.sessionState(), nil
}

func parseClaudeModels(raw []any) []claudeModel {
	var models []claudeModel
	for _, m := range raw {
		entry, ok := m.(map[string]any)
		if !ok || strField(entry, "value") == "" {
			continue
		}
		model := claudeModel{value: strField(entry, "value"), name: strField(entry, "displayName"), description: strField(entry, "description")}
		if model.name == "" {
			model.name = model.value
		}
		model.autoMode, _ = entry["supportsAutoMode"].(bool)
		levels, _ := entry["supportedEffortLevels"].([]any)
		for _, level := range levels {
			if s, ok := level.(string); ok {
				model.effortLevels = append(model.effortLevels, s)
			}
		}
		models = append(models, model)
	}
	return models
}

func parseClaudeCommands(raw []any) []any {
	var commands []any
	for _, c := range raw {
		cmd, ok := c.(map[string]any)
		if !ok || strField(cmd, "name") == "" {
			continue
		}
		entry := map[string]any{"name": strField(cmd, "name"), "description": strField(cmd, "description")}
		if hint := strField(cmd, "argumentHint"); hint != "" {
			entry["input"] = map[string]any{"hint": hint}
		}
		commands = append(commands, entry)
	}
	return commands
}

// adoptInitResponse reads the slash commands and models from the CLI's initialize response.
func (d *claudeDriver) adoptInitResponse(rsp map[string]any) {
	rawCommands, _ := rsp["commands"].([]any)
	commands := parseClaudeCommands(rawCommands)
	rawModels, _ := rsp["models"].([]any)
	models := parseClaudeModels(rawModels)
	d.lock.Lock()
	d.models = models
	if d.currentModelLocked() == nil && len(models) > 0 {
		d.model = models[0].value
	}
	d.lock.Unlock()
	if len(commands) > 0 {
		d.emit(map[string]any{"sessionUpdate": "available_commands_update", "availableCommands": commands})
	}
}

func (d *claudeDriver) loadSession(ctx context.Context, sessionId string, cwd string) (any, error) {
	path := claudeTranscriptPath(sessionId, cwd)
	if path == "" {
		return nil, &RpcError{Code: ErrCodeResourceNotFnd, Message: "session not found: " + sessionId}
	}
	state, err := d.openSession(ctx, sessionId, cwd, "--resume="+sessionId)
	if err != nil {
		return nil, err
	}
	if err := claudeReplayTranscript(path, d.emit); err != nil {
		return nil, err
	}
	go d.refreshUsage(d.getProc(), nil)
	return state, nil
}

// deleteSession stops the CLI first when it serves the session being deleted, so it cannot write the transcript back.
func (d *claudeDriver) deleteSession(sessionId string) (any, error) {
	activeId, cwd := d.getSession()
	if activeId == sessionId {
		d.stopProc()
		d.setSession(nil, "", "")
	}
	if err := claudeDeleteSession(sessionId, cwd); err != nil {
		return nil, err
	}
	return map[string]any{}, nil
}

func (d *claudeDriver) activeProc() (*claudeProc, error) {
	proc := d.getProc()
	if proc == nil || !proc.alive() {
		return nil, fmt.Errorf("no active Claude Code session")
	}
	return proc, nil
}

func (d *claudeDriver) setMode(ctx context.Context, modeId string) (any, error) {
	proc, err := d.activeProc()
	if err != nil {
		return nil, err
	}
	if _, err := proc.control(ctx, map[string]any{"subtype": "set_permission_mode", "mode": modeId}, claudeControlTimeout); err != nil {
		return nil, err
	}
	d.lock.Lock()
	d.mode = modeId
	d.lock.Unlock()
	return map[string]any{}, nil
}

func (d *claudeDriver) setConfigOption(ctx context.Context, configId string, value string) (any, error) {
	proc, err := d.activeProc()
	if err != nil {
		return nil, err
	}
	switch configId {
	case claudeModelOptionId:
		if _, err := proc.control(ctx, map[string]any{"subtype": "set_model", "model": value}, claudeControlTimeout); err != nil {
			return nil, err
		}
		d.lock.Lock()
		d.model = value
		d.lock.Unlock()
		// a level the new model does not offer falls back to the model's default
		if !d.effortIsSupported() {
			if err := d.applyEffort(ctx, proc, claudeDefaultValue); err != nil {
				return nil, err
			}
		}
	case claudeEffortOptionId:
		if err := d.applyEffort(ctx, proc, value); err != nil {
			return nil, err
		}
	default:
		return nil, &RpcError{Code: ErrCodeInvalidParams, Message: "unknown config option: " + configId}
	}
	d.lock.Lock()
	defer d.lock.Unlock()
	return map[string]any{"configOptions": d.configOptionsLocked()}, nil
}

func (d *claudeDriver) effortIsSupported() bool {
	d.lock.Lock()
	defer d.lock.Unlock()
	if d.effort == claudeDefaultValue {
		return true
	}
	current := d.currentModelLocked()
	if current == nil {
		return false
	}
	for _, level := range current.effortLevels {
		if level == d.effort {
			return true
		}
	}
	return false
}

// applyEffort pins the thinking effort. A null effortLevel returns the CLI to the model's own default.
func (d *claudeDriver) applyEffort(ctx context.Context, proc *claudeProc, value string) error {
	var level any
	if value != claudeDefaultValue && value != "" {
		level = value
	} else {
		value = claudeDefaultValue
	}
	request := map[string]any{"subtype": "apply_flag_settings", "settings": map[string]any{"effortLevel": level}}
	if _, err := proc.control(ctx, request, claudeControlTimeout); err != nil {
		return err
	}
	d.lock.Lock()
	d.effort = value
	d.lock.Unlock()
	return nil
}

func (d *claudeDriver) prompt(ctx context.Context, blocks []any) (any, error) {
	sessionId, cwd := d.getSession()
	if sessionId == "" {
		return nil, fmt.Errorf("no Claude Code session")
	}
	proc := d.getProc()
	if proc == nil || !proc.alive() {
		// the CLI exited between turns; its transcript is on disk, so the session resumes transparently
		if _, err := d.openSession(ctx, sessionId, cwd, "--resume="+sessionId); err != nil {
			return nil, err
		}
		proc = d.getProc()
	}
	turn, err := proc.beginTurn()
	if err != nil {
		return nil, err
	}
	message := map[string]any{
		"type":               "user",
		"message":            map[string]any{"role": "user", "content": claudePromptContent(blocks)},
		"parent_tool_use_id": nil,
		"session_id":         sessionId,
	}
	if err := proc.write(message); err != nil {
		proc.endTurn()
		return nil, fmt.Errorf("claude write prompt: %w", err)
	}
	select {
	case res := <-turn:
		if res.err != nil {
			return nil, res.err
		}
		return map[string]any{"stopReason": res.stopReason}, nil
	case <-proc.exited:
		proc.endTurn()
		return nil, fmt.Errorf("Claude Code exited during the turn")
	case <-ctx.Done():
		proc.endTurn()
		return nil, ctx.Err()
	case <-d.done:
		return nil, fmt.Errorf("connection closed")
	}
}

func (d *claudeDriver) emit(update map[string]any) {
	sessionId, _ := d.getSession()
	d.emitForSession(sessionId, update)
}

func (d *claudeDriver) emitForSession(sessionId string, update map[string]any) {
	params, err := json.Marshal(map[string]any{"sessionId": sessionId, "update": update})
	if err != nil {
		return
	}
	d.host.HandleNotification(MethodSessionUpdate, params)
}

// ---------------------------------------------------------------- process + control protocol

func (d *claudeDriver) startProc(cwd string, sessionArg string) (*claudeProc, error) {
	d.lock.Lock()
	mode := d.mode
	d.lock.Unlock()
	// --permission-prompt-tool stdio makes the CLI ask for tool permission over the control channel
	args := []string{"--output-format", "stream-json", "--verbose", "--input-format", "stream-json",
		"--include-partial-messages", "--permission-prompt-tool", "stdio", sessionArg}
	if mode != "" && mode != "default" {
		args = append(args, "--permission-mode", mode)
	}
	args = append(args, d.spec.Args...)
	command := AgentCommand(AgentKindClaude, d.spec.Command)
	cmd := exec.Command(resolveCommand(command), args...)
	cmd.Dir = cwd
	cmd.Env = claudeEnv(d.spec.Env)
	setProcessGroup(cmd)
	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, err
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		return nil, fmt.Errorf("cannot start Claude Code (%s): %w", command, err)
	}
	proc := &claudeProc{
		cmd:          cmd,
		stdin:        stdin,
		exited:       make(chan struct{}),
		pending:      make(map[string]chan claudeControlReply),
		toolNames:    make(map[string]string),
		streamedMsgs: make(map[string]bool),
	}
	var readers sync.WaitGroup
	readers.Add(2)
	go func() {
		defer readers.Done()
		d.readLoop(proc, stdout)
	}()
	go func() {
		defer readers.Done()
		scanner := bufio.NewScanner(stderr)
		scanner.Buffer(make([]byte, 64*1024), 1024*1024)
		for scanner.Scan() {
			d.host.LogStderr(scanner.Text())
		}
	}()
	go func() {
		// Wait closes the pipes, so both readers must drain first
		readers.Wait()
		_ = cmd.Wait()
		close(proc.exited)
		proc.failPending(fmt.Errorf("Claude Code exited"))
	}()
	return proc, nil
}

// claudeEnv follows the SDKs: CLAUDECODE marks a nested session and must not leak into the child.
func claudeEnv(extra map[string]string) []string {
	var env []string
	for _, kv := range buildEnv(extra) {
		if strings.HasPrefix(kv, "CLAUDECODE=") || strings.HasPrefix(kv, "CLAUDE_CODE_ENTRYPOINT=") {
			continue
		}
		env = append(env, kv)
	}
	return append(env, "CLAUDE_CODE_ENTRYPOINT="+claudeEntrypoint)
}

func (p *claudeProc) write(v any) error {
	data, err := json.Marshal(v)
	if err != nil {
		return err
	}
	p.writeLock.Lock()
	defer p.writeLock.Unlock()
	_, err = p.stdin.Write(append(data, '\n'))
	return err
}

func (p *claudeProc) addPending(id string, ch chan claudeControlReply) {
	p.lock.Lock()
	defer p.lock.Unlock()
	p.pending[id] = ch
}

func (p *claudeProc) takePending(id string) chan claudeControlReply {
	p.lock.Lock()
	defer p.lock.Unlock()
	ch := p.pending[id]
	delete(p.pending, id)
	return ch
}

func (p *claudeProc) failPending(err error) {
	p.lock.Lock()
	pending := p.pending
	p.pending = make(map[string]chan claudeControlReply)
	p.lock.Unlock()
	for _, ch := range pending {
		ch <- claudeControlReply{err: err}
	}
}

// control sends one control_request and waits for its control_response.
func (p *claudeProc) control(ctx context.Context, request map[string]any, timeout time.Duration) (map[string]any, error) {
	id := fmt.Sprintf("req_%d", p.nextReq.Add(1))
	ch := make(chan claudeControlReply, 1)
	p.addPending(id, ch)
	if err := p.write(map[string]any{"type": "control_request", "request_id": id, "request": request}); err != nil {
		p.takePending(id)
		return nil, err
	}
	select {
	case reply := <-ch:
		return reply.response, reply.err
	case <-time.After(timeout):
		p.takePending(id)
		return nil, fmt.Errorf("Claude Code did not answer %v within %s", request["subtype"], timeout)
	case <-ctx.Done():
		p.takePending(id)
		return nil, ctx.Err()
	}
}

func (p *claudeProc) respond(requestId string, response map[string]any) {
	_ = p.write(map[string]any{"type": "control_response", "response": map[string]any{"subtype": "success", "request_id": requestId, "response": response}})
}

func (p *claudeProc) respondError(requestId string, message string) {
	_ = p.write(map[string]any{"type": "control_response", "response": map[string]any{"subtype": "error", "request_id": requestId, "error": message}})
}

func (p *claudeProc) beginTurn() (chan claudeTurnResult, error) {
	p.lock.Lock()
	defer p.lock.Unlock()
	if p.turn != nil {
		return nil, fmt.Errorf("a turn is already running")
	}
	p.turn = make(chan claudeTurnResult, 1)
	p.cancelRequested = false
	return p.turn, nil
}

func (p *claudeProc) endTurn() (chan claudeTurnResult, bool) {
	p.lock.Lock()
	defer p.lock.Unlock()
	turn := p.turn
	cancelled := p.cancelRequested
	p.turn = nil
	p.cancelRequested = false
	return turn, cancelled
}

func (p *claudeProc) markCancelRequested() {
	p.lock.Lock()
	defer p.lock.Unlock()
	p.cancelRequested = true
}

// ---------------------------------------------------------------- stream translation

func (d *claudeDriver) readLoop(proc *claudeProc, stdout io.Reader) {
	reader := bufio.NewReaderSize(stdout, 1024*1024)
	for {
		line, err := reader.ReadBytes('\n')
		if len(line) > 0 && line[0] == '{' {
			var msg map[string]any
			if json.Unmarshal(line, &msg) == nil {
				d.handleMessage(proc, msg)
			}
		}
		if err != nil {
			return
		}
	}
}

func (d *claudeDriver) handleMessage(proc *claudeProc, msg map[string]any) {
	switch strField(msg, "type") {
	case "control_response":
		proc.deliverControlResponse(msg)
	case "control_request":
		go d.handleControlRequest(proc, msg)
	case "stream_event":
		d.handleStreamEvent(proc, msg)
	case "rate_limit_event":
		d.updateClaudeRateLimits(proc, msg)
	case "assistant", "user":
		d.handleConversationMessage(proc, msg)
	case "system":
		d.handleSystem(proc, msg)
	case "result":
		d.handleResult(proc, msg)
	}
}

func (p *claudeProc) deliverControlResponse(msg map[string]any) {
	response, _ := msg["response"].(map[string]any)
	ch := p.takePending(strField(response, "request_id"))
	if ch == nil {
		return
	}
	if strField(response, "subtype") == "error" {
		ch <- claudeControlReply{err: fmt.Errorf("%s", strField(response, "error"))}
		return
	}
	payload, _ := response["response"].(map[string]any)
	ch <- claudeControlReply{response: payload}
}

// isSubagentMessage is true for messages produced inside a Task tool call; the parent tool call stands for them.
func isSubagentMessage(msg map[string]any) bool {
	return strField(msg, "parent_tool_use_id") != ""
}

func (d *claudeDriver) handleStreamEvent(proc *claudeProc, msg map[string]any) {
	if isSubagentMessage(msg) {
		return
	}
	event, _ := msg["event"].(map[string]any)
	switch strField(event, "type") {
	case "message_start":
		message, _ := event["message"].(map[string]any)
		proc.lock.Lock()
		proc.curMsgId = strField(message, "id")
		proc.lock.Unlock()
	case "content_block_start":
		block, _ := event["content_block"].(map[string]any)
		if strField(block, "type") == "tool_use" && strField(block, "name") != "TodoWrite" {
			proc.lock.Lock()
			proc.toolNames[strField(block, "id")] = strField(block, "name")
			proc.lock.Unlock()
			d.emit(claudeToolCall(strField(block, "id"), strField(block, "name"), nil, "pending"))
		}
	case "content_block_delta":
		delta, _ := event["delta"].(map[string]any)
		kind, text := "", ""
		switch strField(delta, "type") {
		case "text_delta":
			kind, text = "agent_message_chunk", strField(delta, "text")
		case "thinking_delta":
			kind, text = "agent_thought_chunk", strField(delta, "thinking")
		}
		if text == "" {
			return
		}
		proc.lock.Lock()
		msgId := proc.curMsgId
		proc.streamedMsgs[msgId] = true
		proc.lock.Unlock()
		d.emit(claudeChunk(kind, map[string]any{"type": "text", "text": text}, msgId))
	}
}

func (d *claudeDriver) handleConversationMessage(proc *claudeProc, msg map[string]any) {
	if isSubagentMessage(msg) {
		return
	}
	role := strField(msg, "type")
	message, _ := msg["message"].(map[string]any)
	msgId := strField(message, "id")
	proc.lock.Lock()
	streamed := proc.streamedMsgs[msgId]
	if usage, ok := message["usage"].(map[string]any); ok && role == "assistant" {
		proc.contextUsed = numField(usage, "input_tokens") + numField(usage, "cache_read_input_tokens") +
			numField(usage, "cache_creation_input_tokens") + numField(usage, "output_tokens")
	}
	content := message["content"]
	if role == "user" {
		// the user's own prompt is already on screen; only tool results are new information
		content = onlyToolResults(content)
	}
	updates := claudeMessageUpdates(role, content, msgId, proc.toolNames, "in_progress", streamed)
	proc.lock.Unlock()
	for _, update := range updates {
		d.emit(update)
	}
}

func onlyToolResults(content any) []any {
	blocks, _ := content.([]any)
	var out []any
	for _, b := range blocks {
		if block, ok := b.(map[string]any); ok && strField(block, "type") == "tool_result" {
			out = append(out, block)
		}
	}
	return out
}

func (d *claudeDriver) handleSystem(proc *claudeProc, msg map[string]any) {
	if strField(msg, "subtype") != "init" {
		return
	}
	d.lock.Lock()
	if proc != d.proc {
		d.lock.Unlock()
		return
	}
	sessionId := d.sessionId
	cwd := strField(msg, "cwd")
	cwdChanged := cwd != "" && cwd != d.cwd
	if cwdChanged {
		d.cwd = cwd
	}
	mode := strField(msg, "permissionMode")
	changed := mode != "" && mode != d.mode
	if changed {
		d.mode = mode
	}
	d.lock.Unlock()
	if cwdChanged {
		d.emitForSession(sessionId, map[string]any{"sessionUpdate": "session_info_update", "cwd": cwd})
	}
	if changed {
		d.emitForSession(sessionId, map[string]any{"sessionUpdate": "current_mode_update", "currentModeId": mode})
	}
}

func (d *claudeDriver) handleResult(proc *claudeProc, msg map[string]any) {
	go d.refreshUsage(proc, msg)
	turn, cancelled := proc.endTurn()
	if turn == nil {
		return
	}
	subtype := strField(msg, "subtype")
	isError, _ := msg["is_error"].(bool)
	switch {
	case cancelled:
		turn <- claudeTurnResult{stopReason: StopReasonCancelled}
	case subtype == "error_max_turns":
		turn <- claudeTurnResult{stopReason: StopReasonMaxTurnRequests}
	case subtype == "success" && !isError:
		turn <- claudeTurnResult{stopReason: StopReasonEndTurn}
	default:
		detail := strField(msg, "result")
		if detail == "" {
			detail = subtype
		}
		turn <- claudeTurnResult{err: fmt.Errorf("Claude Code: %s", detail)}
	}
}

// refreshUsage reports the context window: the CLI's own count when it answers get_context_usage,
// otherwise the last response's token usage against the window size the turn result carries.
func (d *claudeDriver) refreshUsage(proc *claudeProc, result map[string]any) {
	if proc == nil || !proc.alive() {
		return
	}
	used, size := 0.0, 0.0
	request := map[string]any{"subtype": "get_context_usage", "detail": "summary"}
	if rsp, err := proc.control(context.Background(), request, claudeControlTimeout); err == nil {
		used, size = numField(rsp, "totalTokens"), numField(rsp, "maxTokens")
	}
	if size <= 0 {
		modelUsage, _ := result["modelUsage"].(map[string]any)
		for _, v := range modelUsage {
			if usage, ok := v.(map[string]any); ok && numField(usage, "contextWindow") > size {
				size = numField(usage, "contextWindow")
			}
		}
		proc.lock.Lock()
		used = proc.contextUsed
		proc.lock.Unlock()
	}
	if size <= 0 {
		return
	}
	update := map[string]any{"sessionUpdate": "usage_update", "used": used, "size": size}
	if cost, ok := result["total_cost_usd"].(float64); ok {
		update["cost"] = map[string]any{"amount": cost, "currency": "USD"}
	}
	d.emit(update)
}

// ---------------------------------------------------------------- permission + questions

func (d *claudeDriver) handleControlRequest(proc *claudeProc, msg map[string]any) {
	requestId := strField(msg, "request_id")
	request, _ := msg["request"].(map[string]any)
	if strField(request, "subtype") != "can_use_tool" {
		proc.respondError(requestId, "Unsupported control request subtype: "+strField(request, "subtype"))
		return
	}
	input, _ := request["input"].(map[string]any)
	if strField(request, "tool_name") == "AskUserQuestion" {
		proc.respond(requestId, d.askUserQuestion(input))
		return
	}
	proc.respond(requestId, d.requestToolPermission(request, input))
}

func (d *claudeDriver) askHost(method string, params map[string]any) map[string]any {
	raw, _ := json.Marshal(params)
	result, rpcErr := d.host.HandleRequest(context.Background(), method, raw)
	if rpcErr != nil {
		return nil
	}
	out, _ := result.(map[string]any)
	return out
}

func denyTool(message string) map[string]any {
	return map[string]any{"behavior": "deny", "message": message}
}

func (d *claudeDriver) requestToolPermission(request map[string]any, input map[string]any) map[string]any {
	sessionId, _ := d.getSession()
	name := strField(request, "tool_name")
	toolCall := claudeToolCall(strField(request, "tool_use_id"), name, input, "pending")
	delete(toolCall, "sessionUpdate")
	if title := strField(request, "title"); title != "" {
		toolCall["title"] = title
	}
	if name == "ExitPlanMode" {
		if plan := strField(input, "plan"); plan != "" {
			toolCall["content"] = []any{map[string]any{"type": "content", "content": map[string]any{"type": "text", "text": plan}}}
		}
	}
	suggestions, _ := request["permission_suggestions"].([]any)
	options := []any{map[string]any{"optionId": "allow", "name": "Allow", "kind": "allow_once"}}
	if len(suggestions) > 0 {
		options = append(options, map[string]any{"optionId": "allow_always", "name": "Always allow", "kind": "allow_always"})
	}
	options = append(options, map[string]any{"optionId": "reject", "name": "Reject", "kind": "reject_once"})
	result := d.askHost(MethodSessionRequestPermission, map[string]any{"sessionId": sessionId, "toolCall": toolCall, "options": options})
	outcome, _ := result["outcome"].(map[string]any)
	if strField(outcome, "outcome") != PermissionOutcomeSelected {
		return denyTool("The user cancelled this tool call.")
	}
	switch strField(outcome, "optionId") {
	case "allow":
		return map[string]any{"behavior": "allow", "updatedInput": input}
	case "allow_always":
		return map[string]any{"behavior": "allow", "updatedInput": input, "updatedPermissions": suggestions}
	}
	return denyTool("The user rejected this tool call.")
}

// askUserQuestion shows Claude's multiple-choice questions as an elicitation form and
// returns the answers the way the tool expects them: a map from question text to chosen label.
func (d *claudeDriver) askUserQuestion(input map[string]any) map[string]any {
	sessionId, _ := d.getSession()
	questions, _ := input["questions"].([]any)
	properties := map[string]any{}
	var required []any
	keyToQuestion := map[string]string{}
	for idx, q := range questions {
		question, ok := q.(map[string]any)
		if !ok {
			continue
		}
		var labels []any
		rawOptions, _ := question["options"].([]any)
		for _, o := range rawOptions {
			if opt, ok := o.(map[string]any); ok && strField(opt, "label") != "" {
				labels = append(labels, strField(opt, "label"))
			}
		}
		key := fmt.Sprintf("q%d", idx)
		keyToQuestion[key] = strField(question, "question")
		prop := map[string]any{"type": "string", "title": strField(question, "question")}
		if len(labels) > 0 {
			prop["enum"] = labels
		}
		properties[key] = prop
		required = append(required, key)
	}
	result := d.askHost(MethodElicitationCreate, map[string]any{
		"sessionId":       sessionId,
		"mode":            "form",
		"message":         "Claude has a question",
		"requestedSchema": map[string]any{"type": "object", "properties": properties, "required": required},
	})
	if strField(result, "action") != "accept" {
		return denyTool("The user declined to answer.")
	}
	content, _ := result["content"].(map[string]any)
	answers := map[string]any{}
	for key, question := range keyToQuestion {
		answers[question] = fmt.Sprint(content[key])
	}
	updated := map[string]any{}
	for k, v := range input {
		updated[k] = v
	}
	updated["answers"] = answers
	return map[string]any{"behavior": "allow", "updatedInput": updated}
}
