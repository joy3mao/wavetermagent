// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: Codex App Server 的线程、模型、回合和审查接口。
// [OUTPUT]: 新建 Full Access 会话、恢复历史、配置模型和上下文用量。
// [POS]: 历史列表优先读取 Codex 索引。会话层沿用 ACP 配置项与更新事件。
// [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md

package acp

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
)

type codexModel struct {
	Model       string        `json:"model"`
	DisplayName string        `json:"displayName"`
	Description string        `json:"description"`
	IsDefault   bool          `json:"isDefault"`
	Effort      string        `json:"defaultReasoningEffort"`
	Efforts     []codexEffort `json:"supportedReasoningEfforts"`
}

type codexEffort struct {
	Value       string `json:"reasoningEffort"`
	Description string `json:"description"`
}

type codexMode struct {
	ID   string `json:"mode"`
	Name string `json:"name"`
}

type codexThreadResponse struct {
	ApprovalPolicy    any                   `json:"approvalPolicy"`
	ApprovalsReviewer string                `json:"approvalsReviewer"`
	Sandbox           struct{ Type string } `json:"sandbox"`
	CollaborationMode codexMode             `json:"collaborationMode"`
	Cwd               string                `json:"cwd"`
	Model             string                `json:"model"`
	ModelProvider     string                `json:"modelProvider"`
	Effort            string                `json:"reasoningEffort"`
	HistoryCursor     string                `json:"turnsBackwardsCursor"`
	Thread            struct {
		ID    string           `json:"id"`
		Cwd   string           `json:"cwd"`
		Turns []codexSavedTurn `json:"turns"`
	} `json:"thread"`
}

type codexSavedTurn struct {
	Items []map[string]any `json:"items"`
}

type codexUsage struct {
	Used float64
	Size float64
}

func (d *codexDriver) openSession(ctx context.Context, cwd string) (any, error) {
	params := map[string]any{
		"sandbox": codexFullAccessMode, "approvalPolicy": codexNeverApprove, "approvalsReviewer": codexUserReviewer,
	}
	if cwd != "" {
		params["cwd"] = cwd
	}
	return d.startThread(ctx, cwd, codexMethodThreadStart, params)
}

func (d *codexDriver) loadSession(ctx context.Context, sessionId, cwd string) (any, error) {
	if sessionId == "" {
		return nil, &RpcError{Code: ErrCodeResourceNotFnd, Message: "missing Codex session ID"}
	}
	// Resume uses the thread's stored cwd. The client's cwd is a launch fallback.
	return d.startThread(ctx, cwd, codexMethodThreadResume, map[string]any{"threadId": sessionId})
}

func (d *codexDriver) startThread(ctx context.Context, cwd, method string, params map[string]any) (any, error) {
	d.sessionLock.Lock()
	defer d.sessionLock.Unlock()
	if err := d.ensureProc(ctx, cwd); err != nil {
		return nil, err
	}
	if err := d.signInError(ctx); err != nil {
		return nil, err
	}
	var rsp codexThreadResponse
	readOnly := false
	if err := d.callSetup(ctx, d.conn, method, params, &rsp); err != nil {
		threadId := strField(params, "threadId")
		var rpcErr *RpcError
		if method != codexMethodThreadResume || !errors.As(err, &rpcErr) || rpcErr.Code != ErrCodeInvalidRequest ||
			rpcErr.Message != fmt.Sprintf("thread %s already has an active writer", threadId) {
			return nil, err
		}
		readOnly = true
		if err := d.callSetup(ctx, d.conn, "thread/read", map[string]any{"threadId": threadId, "includeTurns": true}, &rsp); err != nil {
			return nil, fmt.Errorf("codex thread/read: %w", err)
		}
	}
	id := rsp.Thread.ID
	if id == "" {
		return nil, fmt.Errorf("codex %s returned no thread ID", method)
	}
	if rsp.Cwd != "" {
		cwd = rsp.Cwd
	} else if rsp.Thread.Cwd != "" {
		cwd = rsp.Thread.Cwd
	}
	history := rsp.Thread.Turns
	if len(history) == 0 && (rsp.HistoryCursor != "" || readOnly) {
		var err error
		history, err = d.listHistory(ctx, id)
		if err != nil {
			return nil, fmt.Errorf("codex thread/turns/list: %w", err)
		}
	}
	var models []codexModel
	var modes []codexMode
	var skills []codexSkill
	if !readOnly {
		var err error
		models, err = d.listModels(ctx, rsp.ModelProvider)
		if err != nil {
			return nil, err
		}
		modes = d.listModes(ctx)
		skills, _ = d.listSkills(ctx, cwd, false)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	select {
	case <-d.conn.Done():
		return nil, d.procError(d.conn, "Codex exited during session setup")
	default:
	}
	d.lock.Lock()
	previous := d.sessionId
	wasReadOnly := d.readOnly
	previousBusy := d.turns[previous] != nil
	d.sessionId, d.cwd, d.models, d.modes, d.readOnly = id, cwd, models, modes, readOnly
	d.skills = skills
	d.permissionPreset = ""
	for _, preset := range codexPermissionPresets {
		reviewer := rsp.ApprovalsReviewer
		if reviewer == "" {
			reviewer = "user"
		}
		if reviewer == "guardian_subagent" {
			reviewer = "auto_review"
		}
		if rsp.Sandbox.Type == preset.sandbox && rsp.ApprovalPolicy == preset.approval && reviewer == preset.reviewer {
			d.permissionPreset = preset.id
			break
		}
	}
	selection, remembered := d.selections[id]
	if !readOnly && !remembered {
		selection = codexSelection{model: rsp.Model, effort: rsp.Effort}
		if selection.model == "" {
			for _, model := range models {
				if model.IsDefault {
					selection.model = model.Model
					break
				}
			}
		}
		if model := d.findModelLocked(selection.model); model != nil && selection.effort == "" {
			selection.effort = model.Effort
		}
		d.selections[id] = selection
	}
	usage := d.usage[id]
	state := map[string]any{"sessionId": id, "cwd": cwd, "configOptions": d.configOptionsLocked(selection), "readOnly": readOnly}
	// An explicit selection follows the session across reopens in this connection.
	// With no selection, leave the server's effective collaboration mode in place.
	mode := selection.mode
	if mode == "" {
		mode = rsp.CollaborationMode.ID
	}
	if mode == "" {
		mode = "default"
	}
	if selection.model != "" && len(modes) > 1 {
		state["modes"] = d.modesLocked(mode)
	}
	d.lock.Unlock()
	if previous != "" && previous != id && !wasReadOnly {
		if previousBusy {
			d.cancelSession(previous)
		} else {
			// Leaving a subscribed thread permits Codex to release its writer after the idle grace period.
			_ = d.callSetup(ctx, d.conn, "thread/unsubscribe", map[string]any{"threadId": previous}, nil)
		}
	}

	commands := codexAvailableCommands(skills)
	if readOnly {
		commands = []any{}
	}
	d.emit(id, map[string]any{"sessionUpdate": "available_commands_update", "availableCommands": commands})
	if usage.Size > 0 {
		d.emitUsage(id, usage)
	}
	d.replayHistory(id, history)
	return state, nil
}

func (d *codexDriver) closeSession(ctx context.Context, sessionId string) (any, error) {
	d.sessionLock.Lock()
	defer d.sessionLock.Unlock()
	d.lock.Lock()
	active := sessionId != "" && sessionId == d.sessionId
	readOnly := active && d.readOnly
	if active {
		d.sessionId = ""
		d.cwd = ""
		d.readOnly = false
	}
	busy := d.turns[sessionId] != nil
	conn := d.conn
	d.lock.Unlock()

	if busy {
		d.cancelSession(sessionId)
	}
	if conn != nil && sessionId != "" && !busy && !readOnly {
		if err := d.callSetup(ctx, conn, "thread/unsubscribe", map[string]any{"threadId": sessionId}, nil); err != nil {
			return nil, err
		}
	}
	return map[string]any{}, nil
}

func (d *codexDriver) deleteSession(ctx context.Context, sessionId string) (any, error) {
	if sessionId == "" {
		return nil, &RpcError{Code: ErrCodeInvalidParams, Message: "missing Codex session ID"}
	}
	d.sessionLock.Lock()
	defer d.sessionLock.Unlock()
	d.lock.Lock()
	if d.turns[sessionId] != nil {
		d.lock.Unlock()
		return nil, fmt.Errorf("stop the running Codex turn before deleting this session")
	}
	d.deleting = sessionId
	d.lock.Unlock()
	defer func() {
		d.lock.Lock()
		d.deleting = ""
		d.lock.Unlock()
	}()

	if err := d.ensureProc(ctx, ""); err != nil {
		return nil, err
	}
	if err := d.callSetup(ctx, d.conn, "thread/delete", map[string]any{"threadId": sessionId}, nil); err != nil {
		return nil, fmt.Errorf("codex thread/delete: %w", err)
	}

	d.lock.Lock()
	if d.sessionId == sessionId {
		d.sessionId = ""
		d.cwd = ""
		d.readOnly = false
		d.models = nil
		d.modes = nil
	}
	delete(d.usage, sessionId)
	delete(d.selections, sessionId)
	d.lock.Unlock()
	return map[string]any{}, nil
}

func (d *codexDriver) cancelSession(sessionId string) {
	_ = d.Notify(MethodSessionCancel, SessionCancelParams{SessionId: sessionId})
	if fc, ok := d.host.(*Connection); ok {
		fc.CancelSessionRequests(sessionId)
	}
}

func (d *codexDriver) listSessions(ctx context.Context, p map[string]any) (any, error) {
	if err := d.ensureProc(ctx, ""); err != nil {
		return nil, err
	}
	params := map[string]any{"limit": 30}
	for _, key := range []string{"cwd", "cursor"} {
		if value := strField(p, key); value != "" {
			params[key] = value
		}
	}
	var rsp struct {
		Data []struct {
			ID        string `json:"id"`
			Name      string `json:"name"`
			Preview   string `json:"preview"`
			Cwd       string `json:"cwd"`
			UpdatedAt int64  `json:"updatedAt"`
		} `json:"data"`
		NextCursor string `json:"nextCursor"`
	}
	// 保存查询模式，继续分页时使用产生游标的同一种查询。
	const scanCursorPrefix = "scan:"
	cursor := strField(p, "cursor")
	indexed := !strings.HasPrefix(cursor, scanCursorPrefix)
	if indexed {
		params["useStateDbOnly"] = true
	} else {
		params["cursor"] = strings.TrimPrefix(cursor, scanCursorPrefix)
	}
	err := d.callSetup(ctx, d.conn, codexMethodThreadList, params, &rsp)
	if indexed && cursor == "" && ctx.Err() == nil {
		var rpcErr *RpcError
		unsupported := errors.As(err, &rpcErr) && rpcErr.Code == ErrCodeInvalidParams
		if unsupported || (err == nil && len(rsp.Data) == 0 && rsp.NextCursor == "") {
			indexed = false
			delete(params, "useStateDbOnly")
			err = d.callSetup(ctx, d.conn, codexMethodThreadList, params, &rsp)
		}
	}
	if err != nil {
		return nil, fmt.Errorf("codex thread/list: %w", err)
	}
	sessions := make([]any, 0, len(rsp.Data))
	for _, t := range rsp.Data {
		if t.ID == "" {
			continue
		}
		title := t.Name
		if title == "" {
			title = t.Preview
		}
		entry := map[string]any{"sessionId": t.ID, "title": title}
		if t.Cwd != "" {
			entry["cwd"] = t.Cwd
		}
		if t.UpdatedAt > 0 {
			entry["updatedAt"] = time.Unix(t.UpdatedAt, 0).UTC().Format(time.RFC3339)
		}
		sessions = append(sessions, entry)
	}
	result := map[string]any{"sessions": sessions}
	if rsp.NextCursor != "" {
		if indexed {
			result["nextCursor"] = rsp.NextCursor
		} else {
			result["nextCursor"] = scanCursorPrefix + rsp.NextCursor
		}
	}
	return result, nil
}

func (d *codexDriver) listModels(ctx context.Context, provider string) ([]codexModel, error) {
	params := map[string]any{}
	if provider != "" {
		params["modelProvider"] = provider
	}
	var models []codexModel
	for {
		var rsp struct {
			Data       []codexModel `json:"data"`
			NextCursor string       `json:"nextCursor"`
		}
		callCtx, cancel := context.WithTimeout(ctx, codexModelListTimeout)
		err := d.conn.Call(callCtx, "model/list", params, &rsp)
		cancel()
		if err != nil {
			// A signed-out app-server leaves model/list unanswered, so a timeout is the first
			// moment we can tell the user why nothing happens.
			if errors.Is(err, context.DeadlineExceeded) {
				if signInErr := d.signInError(ctx); signInErr != nil {
					return models, signInErr
				}
				return models, fmt.Errorf(
					"Codex did not answer model/list within %s. Check the network or run `codex login` in a terminal.",
					codexModelListTimeout,
				)
			}
			var rpcErr *RpcError
			if errors.As(err, &rpcErr) && rpcErr.Code == ErrCodeMethodNotFound {
				return models, nil
			}
			return models, d.procError(d.conn, fmt.Sprintf("codex model/list: %v", err))
		}
		models = append(models, rsp.Data...)
		if rsp.NextCursor == "" || params["cursor"] == rsp.NextCursor {
			return models, nil
		}
		params["cursor"] = rsp.NextCursor
	}
}

func (d *codexDriver) listModes(ctx context.Context) []codexMode {
	var response struct {
		Data []codexMode `json:"data"`
	}
	callCtx, cancel := context.WithTimeout(ctx, codexModelListTimeout)
	defer cancel()
	if err := d.conn.Call(callCtx, "collaborationMode/list", map[string]any{}, &response); err != nil {
		return nil
	}
	return slices.DeleteFunc(response.Data, func(mode codexMode) bool { return mode.ID == "" })
}

func (d *codexDriver) modesLocked(current string) map[string]any {
	choices := make([]map[string]string, 0, len(d.modes))
	for _, mode := range d.modes {
		choices = append(choices, map[string]string{"id": mode.ID, "name": mode.Name})
	}
	return map[string]any{"currentModeId": current, "availableModes": choices}
}

func (d *codexDriver) setMode(sessionId, modeId string) (any, error) {
	d.lock.Lock()
	defer d.lock.Unlock()
	selection := d.selections[sessionId]
	if sessionId == "" || sessionId != d.sessionId || d.readOnly || selection.model == "" {
		return nil, fmt.Errorf("Codex collaboration modes are unavailable for this session")
	}
	if !slices.ContainsFunc(d.modes, func(mode codexMode) bool { return mode.ID == modeId }) {
		return nil, &RpcError{Code: ErrCodeInvalidParams, Message: "unknown Codex collaboration mode: " + modeId}
	}
	selection.mode = modeId
	d.selections[sessionId] = selection
	return map[string]any{"modes": d.modesLocked(modeId)}, nil
}

func (d *codexDriver) findModelLocked(value string) *codexModel {
	for i := range d.models {
		if d.models[i].Model == value {
			return &d.models[i]
		}
	}
	return nil
}

func (d *codexDriver) configOptionsLocked(selection codexSelection) []any {
	options := []any{}
	if !d.readOnly {
		options = append(options, d.permissionOptionLocked())
	}
	if len(d.models) == 0 {
		return options
	}
	modelChoices := make([]any, 0, len(d.models)+1)
	for _, model := range d.models {
		name := model.DisplayName
		if name == "" {
			name = model.Model
		}
		modelChoices = append(modelChoices, map[string]any{"value": model.Model, "name": name, "description": model.Description})
	}
	current := d.findModelLocked(selection.model)
	if current == nil && selection.model != "" {
		modelChoices = append(modelChoices, map[string]any{"value": selection.model, "name": selection.model})
	}
	options = append(options, map[string]any{
		"id": "model", "name": "Model", "type": "select", "category": "model",
		"currentValue": selection.model, "options": modelChoices,
	})
	if current != nil && len(current.Efforts) > 0 {
		choices := make([]any, 0, len(current.Efforts))
		for _, effort := range current.Efforts {
			choices = append(choices, map[string]any{"value": effort.Value, "name": effort.Value, "description": effort.Description})
		}
		options = append(options, map[string]any{
			"id": "effort", "name": "Thinking", "type": "select", "category": "thought_level",
			"currentValue": selection.effort, "options": choices,
		})
	}
	return options
}

func (d *codexDriver) setConfigOption(sessionId, id, value string) (any, error) {
	d.lock.Lock()
	defer d.lock.Unlock()
	if sessionId == "" || sessionId != d.sessionId {
		return nil, fmt.Errorf("Codex session is not active")
	}
	selection := d.selections[sessionId]
	switch id {
	case "model":
		model := d.findModelLocked(value)
		if model == nil {
			return nil, &RpcError{Code: ErrCodeInvalidParams, Message: "unknown Codex model: " + value}
		}
		if selection.model != value {
			selection.model, selection.effort = value, model.Effort
		}
	case "effort":
		model := d.findModelLocked(selection.model)
		if model == nil || !slices.ContainsFunc(model.Efforts, func(effort codexEffort) bool { return effort.Value == value }) {
			return nil, &RpcError{Code: ErrCodeInvalidParams, Message: "unsupported Codex reasoning effort: " + value}
		}
		selection.effort = value
	default:
		return nil, &RpcError{Code: ErrCodeInvalidParams, Message: "unknown Codex config option: " + id}
	}
	d.selections[sessionId] = selection
	return map[string]any{"configOptions": d.configOptionsLocked(selection)}, nil
}

var codexCommands = []any{
	map[string]any{"name": "rename", "description": "Rename this conversation", "input": map[string]any{"hint": "<name>"}},
	map[string]any{"name": "mcp", "description": "Show MCP server authentication and tool counts"},
	map[string]any{"name": "skills", "description": "Refresh and list skills in this workspace"},
	map[string]any{"name": "status", "description": "Show the model, workspace, and context usage"},
	map[string]any{"name": "compact", "description": "Compact the current conversation"},
	map[string]any{"name": "review", "description": "Review uncommitted changes or use custom review instructions", "input": map[string]any{"hint": "[instructions]"}},
	map[string]any{"name": "review-branch", "description": "Review changes against a base branch", "input": map[string]any{"hint": "<branch>"}},
	map[string]any{"name": "review-commit", "description": "Review a commit", "input": map[string]any{"hint": "<sha>"}},
}

func (d *codexDriver) promptRequest(ctx context.Context, sessionId, cwd string, selection codexSelection, blocks []any) (string, map[string]any, error) {
	params := map[string]any{"threadId": sessionId}
	if len(blocks) == 1 {
		block, _ := blocks[0].(map[string]any)
		if strField(block, "type") == "text" {
			text := strings.TrimSpace(strField(block, "text"))
			command := strings.Fields(text)
			if len(command) > 0 {
				name := command[0]
				args := strings.TrimSpace(strings.TrimPrefix(text, name))
				switch name {
				case "/skills":
					if args != "" {
						return "", nil, fmt.Errorf("usage: /skills")
					}
					skills, err := d.listSkills(ctx, cwd, true)
					if err != nil {
						return "", nil, err
					}
					d.lock.Lock()
					if d.sessionId == sessionId {
						d.skills = skills
					}
					d.lock.Unlock()
					d.emit(sessionId, map[string]any{"sessionUpdate": "available_commands_update", "availableCommands": codexAvailableCommands(skills)})
					names := make([]string, 0, len(skills))
					for _, skill := range skills {
						names = append(names, "`/$"+skill.Name+"`")
					}
					message := "No enabled Codex skills were returned for this workspace."
					if len(names) > 0 {
						message = strings.Join(names, "\n\n")
					}
					d.emitChunk(sessionId, "agent_message_chunk", "", message)
					return "", nil, nil
				case "/rename":
					if args == "" {
						return "", nil, fmt.Errorf("usage: /rename <name>")
					}
					params["name"] = args
					if err := d.callSetup(ctx, d.conn, "thread/name/set", params, nil); err != nil {
						return "", nil, err
					}
					d.emit(sessionId, map[string]any{"sessionUpdate": "session_info_update", "title": args})
					return "", nil, nil
				case "/mcp":
					if args != "" {
						return "", nil, fmt.Errorf("usage: /mcp")
					}
					status, err := d.mcpStatus(ctx, sessionId)
					if err != nil {
						return "", nil, err
					}
					d.emitChunk(sessionId, "agent_message_chunk", "", status)
					return "", nil, nil
				case "/status":
					if args != "" {
						return "", nil, fmt.Errorf("usage: /status")
					}
					d.emitChunk(sessionId, "agent_message_chunk", "", d.formatStatus(sessionId, cwd, selection))
					return "", nil, nil
				case "/compact":
					if args != "" {
						return "", nil, fmt.Errorf("usage: /compact")
					}
					return "thread/compact/start", params, nil
				case "/review", "/review-branch", "/review-commit":
					target := map[string]any{"type": "uncommittedChanges"}
					switch {
					case name == "/review" && args != "":
						target = map[string]any{"type": "custom", "instructions": args}
					case name == "/review-branch" && args != "":
						target = map[string]any{"type": "baseBranch", "branch": args}
					case name == "/review-commit" && args != "":
						target = map[string]any{"type": "commit", "sha": args}
					case name != "/review":
						return "", nil, fmt.Errorf("%s requires a branch or commit", name)
					}
					params["target"] = target
					return "review/start", params, nil
				}
			}
		}
	}
	input := codexUserInput(blocks)
	if len(input) == 0 {
		return "", nil, fmt.Errorf("Codex prompt has no supported content")
	}
	input, err := d.withSkillInput(sessionId, input)
	if err != nil {
		return "", nil, err
	}
	params["input"] = input
	if selection.model != "" {
		params["model"] = selection.model
	}
	if selection.effort != "" {
		params["effort"] = selection.effort
	}
	if selection.mode != "" {
		settings := map[string]any{"model": selection.model, "developer_instructions": nil}
		if selection.effort != "" {
			settings["reasoning_effort"] = selection.effort
		}
		params["collaborationMode"] = map[string]any{"mode": selection.mode, "settings": settings}
	}
	return codexMethodTurnStart, params, nil
}

func (d *codexDriver) formatStatus(sessionId, cwd string, selection codexSelection) string {
	d.lock.Lock()
	usage := d.usage[sessionId]
	d.lock.Unlock()
	status := fmt.Sprintf("Model: %s\n\nWorkspace: %s", selection.model, cwd)
	if selection.effort != "" {
		status += "\n\nThinking: " + selection.effort
	}
	if usage.Size > 0 {
		return status + fmt.Sprintf("\n\nContext: %.0f / %.0f tokens", usage.Used, usage.Size)
	}
	return status + "\n\nContext usage is available after Codex reports token usage."
}

func (d *codexDriver) updateUsage(sessionId string, raw any) {
	data, _ := raw.(map[string]any)
	last, _ := data["last"].(map[string]any)
	// last is the context used by the latest request; total accumulates across turns.
	usage := codexUsage{Used: numField(last, "totalTokens"), Size: numField(data, "modelContextWindow")}
	if usage.Size <= 0 || last == nil {
		return
	}
	d.lock.Lock()
	d.usage[sessionId] = usage
	d.lock.Unlock()
	d.emitUsage(sessionId, usage)
}

func (d *codexDriver) emitUsage(sessionId string, usage codexUsage) {
	d.emit(sessionId, map[string]any{"sessionUpdate": "usage_update", "used": usage.Used, "size": usage.Size})
}

func (d *codexDriver) listHistory(ctx context.Context, sessionId string) ([]codexSavedTurn, error) {
	params := map[string]any{"threadId": sessionId, "sortDirection": "asc", "itemsView": "full"}
	var turns []codexSavedTurn
	for {
		var page struct {
			Data       []codexSavedTurn `json:"data"`
			NextCursor string           `json:"nextCursor"`
		}
		if err := d.callSetup(ctx, d.conn, "thread/turns/list", params, &page); err != nil {
			return nil, err
		}
		turns = append(turns, page.Data...)
		if page.NextCursor == "" || params["cursor"] == page.NextCursor {
			return turns, nil
		}
		params["cursor"] = page.NextCursor
	}
}

func (d *codexDriver) replayHistory(sessionId string, turns []codexSavedTurn) {
	for _, turn := range turns {
		for _, item := range turn.Items {
			id := strField(item, "id")
			switch strField(item, "type") {
			case "userMessage":
				content, _ := item["content"].([]any)
				for _, raw := range content {
					block, _ := raw.(map[string]any)
					if strField(block, "type") == "text" {
						d.emitChunk(sessionId, "user_message_chunk", id, strField(block, "text"))
					}
				}
			case "agentMessage":
				d.emitChunk(sessionId, "agent_message_chunk", id, strField(item, "text"))
			default:
				d.handleItem(sessionId, item, true)
			}
		}
	}
}
