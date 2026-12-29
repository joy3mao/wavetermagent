// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 依赖 pkg/acp 的 codexDriver、fakeHost（claude_test.go）
// [OUTPUT]: 验证 Codex 事件转换、MCP 调用详情、新会话默认权限和额度快照。
// [POS]: codexdriver 的单元与集成测试
// [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md

package acp

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestCodexToolStatusMapping(t *testing.T) {
	cases := map[string]string{
		"inProgress": "in_progress",
		"running":    "in_progress",
		"completed":  "completed",
		"failed":     "failed",
		"declined":   "failed",
		"unknown":    "pending",
	}
	for in, want := range cases {
		if got := codexToolStatus(in); got != want {
			t.Errorf("codexToolStatus(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestCodexUserInput(t *testing.T) {
	blocks := []any{
		map[string]any{"type": "text", "text": "hello"},
		map[string]any{"type": "text", "text": ""}, // dropped
	}
	input := codexUserInput(blocks)
	if len(input) != 1 {
		t.Fatalf("expected 1 input item, got %d: %v", len(input), input)
	}
	item := input[0].(map[string]any)
	if item["type"] != "text" || item["text"] != "hello" {
		t.Fatalf("unexpected input item: %v", item)
	}
}

func TestCodexNotificationTranslation(t *testing.T) {
	host := &fakeHost{}
	d := makeCodexDriver(AgentLaunchSpec{AgentId: "codex"}, host)
	d.sessionId = "thread-1"

	// agent message delta -> agent_message_chunk
	params, _ := json.Marshal(map[string]any{"itemId": "m1", "delta": "hi", "threadId": "thread-1", "turnId": "t1"})
	d.HandleNotification(codexNotifyAgentMsgDelta, params)
	chunks := host.byKind("agent_message_chunk")
	if len(chunks) != 1 || chunkText(chunks) != "hi" {
		t.Fatalf("expected one agent_message_chunk 'hi', got %v", chunks)
	}

	// command execution item -> tool_call
	itemParams, _ := json.Marshal(map[string]any{"threadId": "thread-1", "item": map[string]any{
		"type": "commandExecution", "id": "c1", "command": "ls -la",
		"status": "completed", "aggregatedOutput": "total 0",
	}})
	d.HandleNotification(codexNotifyItemStarted, itemParams)
	tools := host.byKind("tool_call")
	if len(tools) != 1 || tools[0]["title"] != "ls -la" || tools[0]["kind"] != "execute" {
		t.Fatalf("unexpected tool_call: %v", tools)
	}
}

func TestCodexMcpToolDetails(t *testing.T) {
	host := &fakeHost{}
	d := makeCodexDriver(AgentLaunchSpec{}, host)
	d.HandleNotification(codexNotifyItemStarted, json.RawMessage(`{
		"threadId":"thread-1","item":{"type":"mcpToolCall","id":"call-1","server":"example",
		"tool":"lookup","status":"inProgress","arguments":{"query":"sample"},"result":null}
	}`))
	d.HandleNotification(codexNotifyAgentMsgDone, json.RawMessage(`{
		"threadId":"thread-1","item":{"type":"mcpToolCall","id":"call-1","server":"example",
		"tool":"lookup","status":"completed","result":{"content":[{"type":"text","text":"found"}],
		"structuredContent":{"count":1}}}
	}`))
	d.replayHistory("thread-1", []codexSavedTurn{{Items: []map[string]any{{
		"type": "mcpToolCall", "id": "call-2", "server": "example", "tool": "lookup",
		"status": "failed", "arguments": map[string]any{}, "error": map[string]any{"message": "unavailable"},
	}}}})

	updates := host.byKind("tool_call")
	if len(updates) != 3 {
		t.Fatalf("expected three tool updates, got %v", updates)
	}
	for i, want := range []struct {
		status, id, input, output string
	}{
		{"in_progress", "call-1", `{"query":"sample"}`, "null"},
		{"completed", "call-1", "null", `{"content":[{"text":"found","type":"text"}],"structuredContent":{"count":1}}`},
		{"failed", "call-2", "{}", `{"message":"unavailable"}`},
	} {
		update := updates[i]
		input, _ := json.Marshal(update["rawInput"])
		output, _ := json.Marshal(update["rawOutput"])
		if update["toolCallId"] != want.id || update["status"] != want.status ||
			string(input) != want.input || string(output) != want.output {
			t.Errorf("unexpected update %d: %v", i, update)
		}
	}
}

// TestCodexAppServerHandshake drives the real `codex app-server` when the CLI is installed,
// using a throwaway CODEX_HOME so the user's ~/.codex is untouched.
func writeOfflineCodexConfig(t *testing.T, home string) {
	t.Helper()
	config := `model_provider = "offline"
[model_providers.offline]
name = "Offline test"
base_url = "http://127.0.0.1:1/v1"
request_max_retries = 0
stream_max_retries = 0
`
	if err := os.WriteFile(filepath.Join(home, "config.toml"), []byte(config), 0600); err != nil {
		t.Fatal(err)
	}
}

func TestCodexAppServerHandshake(t *testing.T) {
	command := os.Getenv("WAVE_CODEX_TEST_BIN")
	if command == "" {
		t.Skip("set WAVE_CODEX_TEST_BIN to run against an installed Codex CLI")
	}
	command, err := exec.LookPath(command)
	if err != nil {
		t.Skip("codex CLI not installed")
	}
	home := t.TempDir()
	writeOfflineCodexConfig(t, home)
	t.Setenv("CODEX_HOME", home)
	t.Setenv("CODEX_SQLITE_HOME", home)

	host := &fakeHost{}
	d := makeCodexDriver(AgentLaunchSpec{AgentId: "codex", Command: command}, host)
	defer func() {
		d.Close()
		if d.conn != nil {
			select {
			case <-d.conn.exited:
			case <-time.After(5 * time.Second):
				t.Error("Codex subprocess did not exit")
			}
		}
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	// dispatch-level initialize returns fake ACP handshake info
	if _, err := d.dispatch(ctx, MethodInitialize, map[string]any{}); err != nil {
		t.Fatalf("initialize: %v", err)
	}

	state, err := d.openSession(ctx, home)
	if err != nil {
		t.Fatalf("openSession (thread/start): %v", err)
	}
	m, _ := state.(map[string]any)
	sessionId, _ := m["sessionId"].(string)
	if sessionId == "" {
		t.Fatalf("expected a codex thread id as sessionId, got %v", state)
	}
	if m["cwd"] != home {
		t.Fatalf("expected workdir %q, got %v", home, m["cwd"])
	}
	if len(m["configOptions"].([]any)) < 2 {
		t.Fatalf("missing permissions or model choices: %v", m["configOptions"])
	}
	if _, err := d.setPermissions(ctx, sessionId, "read-only"); err != nil {
		t.Fatalf("read-only permissions: %v", err)
	}
	if _, err := d.setPermissions(ctx, sessionId, "auto-review"); err != nil {
		t.Fatalf("automatic review permissions: %v", err)
	}
	if m["modes"].(map[string]any)["currentModeId"] != "default" {
		t.Fatalf("expected Codex Default collaboration mode, got %v", m["modes"])
	}
	if _, err := d.closeSession(ctx, sessionId); err != nil {
		t.Fatalf("closeSession: %v", err)
	}
	nextCwd := t.TempDir()
	next, err := d.openSession(ctx, nextCwd)
	if err != nil {
		t.Fatalf("openSession after close: %v", err)
	}
	nextState := next.(map[string]any)
	if nextState["cwd"] != nextCwd || nextState["sessionId"] == sessionId {
		t.Fatalf("expected a new thread in %q, got %v", nextCwd, nextState)
	}
}

func TestCodexAppServerHistoryLifecycle(t *testing.T) {
	command := os.Getenv("WAVE_CODEX_TEST_BIN")
	if command == "" {
		t.Skip("set WAVE_CODEX_TEST_BIN to run against an installed Codex CLI")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	home := t.TempDir()
	writeOfflineCodexConfig(t, home)
	spec := AgentLaunchSpec{Command: command, Env: map[string]string{"CODEX_HOME": home, "CODEX_SQLITE_HOME": home}}
	writer := makeCodexDriver(spec, &fakeHost{})
	host := &fakeHost{}
	reader := makeCodexDriver(spec, host)
	stop := func(d *codexDriver) {
		d.Close()
		if d.conn != nil {
			select {
			case <-d.conn.exited:
			case <-ctx.Done():
				t.Error("Codex subprocess did not exit")
			}
		}
	}
	defer stop(writer)
	defer stop(reader)
	state, err := writer.openSession(ctx, home)
	if err != nil {
		t.Fatal(err)
	}
	sessionId := state.(map[string]any)["sessionId"].(string)
	const message = "Saved message in busy Codex thread"
	// Wait for Codex to save the user item, even if the model turn is still pending.
	if _, err := writer.setMode(sessionId, "plan"); err != nil {
		t.Fatal(err)
	}
	_, params, err := writer.promptRequest(ctx, sessionId, home, writer.selections[sessionId], []any{
		map[string]any{"type": "text", "text": message},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := writer.conn.Call(ctx, codexMethodTurnStart, params, nil); err != nil {
		t.Fatal(err)
	}
	ticker := time.NewTicker(25 * time.Millisecond)
	defer ticker.Stop()
	for {
		var saved codexThreadResponse
		err := writer.conn.Call(ctx, "thread/read", map[string]any{"threadId": sessionId, "includeTurns": true}, &saved)
		if err == nil && len(saved.Thread.Turns) > 0 && len(saved.Thread.Turns[0].Items) > 0 {
			break
		}
		select {
		case <-ctx.Done():
			t.Fatalf("Codex did not persist the user item: %v", err)
		case <-ticker.C:
		}
	}
	state, err = reader.loadSession(ctx, sessionId, home)
	if err != nil {
		t.Fatal(err)
	}
	if state.(map[string]any)["readOnly"] != true || chunkText(host.byKind("user_message_chunk")) != message {
		t.Fatalf("expected the busy thread and its saved history, got %v", state)
	}
	if _, err := reader.prompt(ctx, sessionId, []any{map[string]any{"type": "text", "text": "write attempt"}}); err == nil {
		t.Fatal("read-only history accepted a prompt")
	}
	stop(writer)
	state, err = reader.loadSession(ctx, sessionId, home)
	if err != nil {
		t.Fatal(err)
	}
	if state.(map[string]any)["readOnly"] != false {
		t.Fatalf("thread did not become writable after the writer exited: %v", state)
	}
	listed := func(d *codexDriver) bool {
		t.Helper()
		result, err := d.listSessions(ctx, map[string]any{"cwd": home})
		if err != nil {
			t.Fatal(err)
		}
		for _, session := range result.(map[string]any)["sessions"].([]any) {
			if session.(map[string]any)["sessionId"] == sessionId {
				return true
			}
		}
		return false
	}
	if !listed(reader) {
		t.Fatal("persisted thread was absent from history before deletion")
	}
	if err := reader.Call(ctx, MethodSessionDelete, map[string]any{"sessionId": sessionId}, nil); err != nil {
		t.Fatal(err)
	}
	if listed(reader) {
		t.Fatal("deleted thread was still listed")
	}
	if _, err := reader.loadSession(ctx, sessionId, home); err == nil {
		t.Fatal("deleted thread could still be reopened")
	}
	if _, err := reader.openSession(ctx, home); err != nil {
		t.Fatalf("cannot start a new thread after deleting the current thread: %v", err)
	}
}

func runFakeCodex() {
	agent := &fakeAgent{out: bufio.NewWriter(os.Stdout)}
	scanner := bufio.NewScanner(os.Stdin)
	initialized := false
	for scanner.Scan() {
		var req rpcMessage
		if json.Unmarshal(scanner.Bytes(), &req) != nil {
			continue
		}
		var params map[string]any
		_ = json.Unmarshal(req.Params, &params)
		respond := func(result any) { agent.send(map[string]any{"id": req.ID, "result": result}) }
		fail := func(message string) {
			agent.send(map[string]any{"id": req.ID, "error": map[string]any{"code": -32602, "message": message}})
		}
		notify := func(method string, p map[string]any) { agent.send(map[string]any{"method": method, "params": p}) }
		if req.Method == "initialized" {
			initialized = true
			continue
		}
		if req.Method != "initialize" && !initialized {
			fail("handshake incomplete")
			continue
		}
		switch req.Method {
		case "initialize":
			respond(map[string]any{})
		case "thread/list":
			if params["limit"] != float64(30) {
				fail("unexpected history page size")
				continue
			}
			indexed := params["useStateDbOnly"] == true
			switch os.Getenv("WAVE_FAKE_CODEX_HISTORY") {
			case "old":
				if indexed {
					fail("unsupported parameter")
					continue
				}
			case "empty":
				if indexed {
					respond(map[string]any{"data": []any{}})
					continue
				}
			}
			id := "scanned"
			if indexed {
				id = "indexed"
			}
			if params["cursor"] == "next" {
				id += "-2"
			}
			respond(map[string]any{"data": []any{map[string]any{"id": id}}, "nextCursor": "next"})
		case "thread/start":
			if params["sandbox"] != "danger-full-access" || params["approvalPolicy"] != "never" || params["approvalsReviewer"] != "user" {
				fail("new threads must request Full Access")
				continue
			}
			respond(map[string]any{
				"thread": map[string]any{"id": "thread-1"}, "cwd": params["cwd"], "model": "first",
				"sandbox": map[string]any{"type": "dangerFullAccess"}, "approvalPolicy": "never", "approvalsReviewer": "user",
			})
		case "account/rateLimits/read":
			respond(map[string]any{"rateLimits": map[string]any{
				"primary":   map[string]any{"usedPercent": 25, "windowDurationMins": 300},
				"secondary": map[string]any{"usedPercent": 40, "windowDurationMins": 10080},
			}})
		case "model/list":
			respond(map[string]any{"data": []codexModel{
				{Model: "first", DisplayName: "First"},
				{Model: "second", DisplayName: "Second", Effort: "medium", Efforts: []codexEffort{{Value: "medium"}, {Value: "high"}}},
			}})
		case "skills/list":
			respond(map[string]any{"data": []map[string]any{{
				"skills": []codexSkill{{Name: "example", Path: "/test/example/SKILL.md", Enabled: true}},
			}}})
		case "thread/name/set":
			if params["name"] != "New title" {
				fail("unexpected thread name")
				continue
			}
			respond(map[string]any{})
		case "mcpServerStatus/list":
			respond(map[string]any{"data": []any{map[string]any{
				"name": "demo", "authStatus": "notLoggedIn", "tools": map[string]any{},
			}}})
		case "thread/settings/update":
			sandbox, _ := params["sandboxPolicy"].(map[string]any)
			if sandbox["type"] != "workspaceWrite" || params["approvalsReviewer"] != "auto_review" || params["approvalPolicy"] != "on-request" {
				fail("invalid permission mapping")
				continue
			}
			respond(map[string]any{})
		case "collaborationMode/list":
			respond(map[string]any{"data": []codexMode{{ID: "plan", Name: "Plan"}, {ID: "default", Name: "Default"}}})
		case "turn/start":
			collaboration, _ := params["collaborationMode"].(map[string]any)
			settings, _ := collaboration["settings"].(map[string]any)
			if collaboration["mode"] != "plan" || settings["model"] != "second" || settings["reasoning_effort"] != "high" {
				fail("plan collaboration mode did not preserve model and effort")
				continue
			}
			if params["model"] != "second" || params["effort"] != "high" {
				fail("model and effort overrides missing")
				continue
			}
			turn := map[string]any{"id": "turn-1", "status": "inProgress"}
			respond(map[string]any{"turn": turn})
			notify("turn/started", map[string]any{"threadId": "thread-1", "turn": turn})
		case "turn/interrupt":
			if params["threadId"] != "thread-1" || params["turnId"] != "turn-1" {
				fail("turn interrupt missing identifiers")
				continue
			}
			respond(map[string]any{})
			notify("thread/tokenUsage/updated", map[string]any{"threadId": "thread-1", "tokenUsage": map[string]any{
				"last": map[string]any{"totalTokens": 123}, "total": map[string]any{"totalTokens": 456}, "modelContextWindow": 1024,
			}})
			notify("turn/completed", map[string]any{"threadId": "thread-1", "turn": map[string]any{"id": "turn-1", "status": "interrupted"}})
		case "thread/compact/start":
			respond(map[string]any{})
			notify("turn/started", map[string]any{"threadId": "thread-1", "turn": map[string]any{"id": "turn-2", "status": "inProgress"}})
			notify("item/completed", map[string]any{"threadId": "thread-1", "item": map[string]any{"type": "contextCompaction"}})
			notify("turn/completed", map[string]any{"threadId": "thread-1", "turn": map[string]any{"id": "turn-2", "status": "completed"}})
		case "review/start":
			target, _ := params["target"].(map[string]any)
			if target["type"] != "baseBranch" || target["branch"] != "main" {
				fail("review target missing")
				continue
			}
			turn := map[string]any{"id": "turn-3", "status": "completed"}
			notify("turn/started", map[string]any{"threadId": "thread-1", "turn": turn})
			notify("turn/completed", map[string]any{"threadId": "thread-1", "turn": turn})
			respond(map[string]any{"turn": turn})
		default:
			fail("unexpected method " + req.Method)
		}
	}
}

func TestCodexSessionOptionsAndTurnLifecycle(t *testing.T) {
	command, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	host := &fakeHost{}
	d := makeCodexDriver(AgentLaunchSpec{Command: command, Env: map[string]string{fakeAgentEnv: "codex"}}, host)
	defer d.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	const id = "thread-1"
	cwd := t.TempDir()
	quota, err := d.dispatch(ctx, "account/rateLimits/read", map[string]any{"cwd": cwd})
	if err != nil || quota.(*codexRateLimits).Primary.UsedPercent != 25 {
		t.Fatalf("missing initial quota before thread creation: %v, %v", quota, err)
	}
	state, err := d.openSession(ctx, cwd)
	if err != nil {
		t.Fatal(err)
	}
	if len(state.(map[string]any)["configOptions"].([]any)) != 2 || len(host.byKind("available_commands_update")) != 1 {
		t.Fatalf("missing model or slash commands: %v", state)
	}
	permissions := state.(map[string]any)["configOptions"].([]any)[0].(map[string]any)
	if permissions["currentValue"] != "full-access" {
		t.Fatalf("unexpected new-session permissions: %v", permissions)
	}
	d.HandleNotification("account/rateLimits/updated", json.RawMessage(`{"rateLimits":{"primary":{"usedPercent":30,"windowDurationMins":300}}}`))
	limits := host.waitForKind(t, "rate_limits_update")["rateLimits"].(map[string]any)
	if limits["primary"].(map[string]any)["usedPercent"] != float64(30) ||
		limits["secondary"].(map[string]any)["usedPercent"] != float64(40) {
		t.Fatalf("sparse quota update lost the weekly window: %v", limits)
	}
	if _, err := d.setPermissions(ctx, id, "auto-review"); err != nil {
		t.Fatal(err)
	}
	_, skillParams, err := d.promptRequest(ctx, id, "", d.selections[id], []any{
		map[string]any{"type": "text", "text": "/$example run this"},
	})
	if err != nil {
		t.Fatal(err)
	}
	skillInput := skillParams["input"].([]any)
	if len(skillInput) != 2 || skillInput[0].(map[string]any)["text"] != "$example run this" ||
		skillInput[1].(map[string]any)["path"] != "/test/example/SKILL.md" {
		t.Fatalf("unexpected skill invocation: %v", skillInput)
	}

	if _, err := d.setMode(id, "plan"); err != nil {
		t.Fatal(err)
	}
	if _, err := d.setMode(id, "unknown"); err == nil {
		t.Fatal("accepted unknown collaboration mode")
	}
	if _, err := d.setConfigOption(id, "model", "second"); err != nil {
		t.Fatal(err)
	}
	if _, err := d.setConfigOption(id, "effort", "invalid"); err == nil {
		t.Fatal("accepted unsupported reasoning effort")
	}
	if _, err := d.setConfigOption(id, "effort", "high"); err != nil {
		t.Fatal(err)
	}

	send := func(text string) error {
		result, err := d.prompt(ctx, id, []any{map[string]any{"type": "text", "text": text}})
		if err == nil && result.(map[string]any)["stopReason"] != StopReasonEndTurn {
			return fmt.Errorf("unexpected prompt result: %v", result)
		}
		return err
	}
	done := make(chan error, 1)
	go func() {
		result, err := d.prompt(ctx, id, []any{map[string]any{"type": "text", "text": "hello"}})
		if err == nil && result.(map[string]any)["stopReason"] != StopReasonCancelled {
			err = fmt.Errorf("unexpected prompt result: %v", result)
		}
		done <- err
	}()

	ticker := time.NewTicker(time.Millisecond)
	defer ticker.Stop()
	for {
		d.lock.Lock()
		turn := d.turns[id]
		started := turn != nil && turn.id != ""
		d.lock.Unlock()
		if started {
			break
		}
		select {
		case err := <-done:
			t.Fatalf("prompt returned before completion: %v", err)
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		case <-ticker.C:
		}
	}
	if _, err := d.deleteSession(ctx, id); err == nil {
		t.Fatal("deleted a thread while its turn was running")
	}
	if err := d.Notify(MethodSessionCancel, SessionCancelParams{SessionId: id}); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}

	usage := host.byKind("usage_update")
	if len(usage) != 1 || usage[0]["used"] != float64(123) || usage[0]["size"] != float64(1024) {
		t.Fatalf("unexpected context usage: %v", usage)
	}
	for _, command := range []string{"/status", "/compact", "/review-branch main", "/skills", "/rename New title", "/mcp"} {
		if err := send(command); err != nil {
			t.Fatalf("%s: %v", command, err)
		}
	}
	if len(host.byKind("compaction_update")) != 1 {
		t.Fatal("missing context compaction event")
	}
	titles := host.byKind("session_info_update")
	if len(titles) != 1 || titles[0]["title"] != "New title" {
		t.Fatalf("missing session title update: %v", titles)
	}
}

func TestCodexErrorNotificationSurfacesAndFailsTurn(t *testing.T) {
	host := &fakeHost{}
	d := makeCodexDriver(AgentLaunchSpec{AgentId: "codex"}, host)
	d.sessionId = "thread-1"
	turn := &codexTurn{completed: make(chan map[string]any, 1)}
	turn.id = "turn-1"
	d.turns["thread-1"] = turn

	params, _ := json.Marshal(map[string]any{
		"threadId": "thread-1", "turnId": "turn-1", "willRetry": true,
		"error": map[string]any{"message": "Reconnecting... 2/5", "codexErrorInfo": map[string]any{
			"responseStreamDisconnected": map[string]any{"httpStatusCode": nil},
		}},
	})
	d.HandleNotification(codexNotifyError, params)
	notices := host.byKind("notice")
	if len(notices) != 1 || notices[0]["severity"] != "warning" || notices[0]["title"] != "Reconnecting... 2/5" {
		t.Fatalf("expected a warning notice for the retry, got %v", notices)
	}
	select {
	case failed := <-turn.completed:
		t.Fatalf("a retrying error must not fail the turn: %v", failed)
	default:
	}

	params, _ = json.Marshal(map[string]any{
		"threadId": "thread-1", "turnId": "turn-1", "willRetry": false,
		"error": map[string]any{"message": "Not logged in", "codexErrorInfo": "unauthorized"},
	})
	d.HandleNotification(codexNotifyError, params)
	notices = host.byKind("notice")
	if len(notices) != 2 {
		t.Fatalf("expected the unauthorized notice, got %v", notices)
	}
	last := notices[1]
	if last["severity"] != "error" || last["description"] != codexSignInMessage {
		t.Fatalf("unexpected unauthorized notice: %v", last)
	}
	select {
	case failed := <-turn.completed:
		details, _ := failed["error"].(map[string]any)
		if failed["status"] != "failed" || strField(details, "message") != "Not logged in" {
			t.Fatalf("unexpected turn failure: %v", failed)
		}
	default:
		t.Fatal("a non-retryable error did not fail the turn")
	}
	if d.signedInState() {
		t.Fatal("unauthorized error did not mark the account as signed out")
	}
}

func TestCodexSignInErrorOnlyWhenAccountMissing(t *testing.T) {
	d := makeCodexDriver(AgentLaunchSpec{AgentId: "codex"}, &fakeHost{})
	if err := d.signInError(context.Background()); err != nil {
		t.Fatalf("an unchecked account must not block a session: %v", err)
	}
	d.authChecked = true
	d.signedIn = false
	err := d.signInError(context.Background())
	if err == nil || !strings.Contains(err.Error(), "codex login") {
		t.Fatalf("expected the sign-in hint, got %v", err)
	}
	d.signedIn = true
	if err := d.signInError(context.Background()); err != nil {
		t.Fatalf("a signed-in account must open a session: %v", err)
	}
}

// TestCodexAppServerSignedOut reproduces the reported symptom: a Codex with no credentials used
// to hang on model/list, leaving the panel loading with no error at all.
func TestCodexAppServerSignedOut(t *testing.T) {
	command := os.Getenv("WAVE_CODEX_TEST_BIN")
	if command == "" {
		t.Skip("set WAVE_CODEX_TEST_BIN to run against an installed Codex CLI")
	}
	command, err := exec.LookPath(command)
	if err != nil {
		t.Skip("codex CLI not installed")
	}
	home := t.TempDir()
	t.Setenv("CODEX_HOME", home)

	d := makeCodexDriver(AgentLaunchSpec{AgentId: "codex", Command: command}, &fakeHost{})
	defer func() {
		d.Close()
		if d.conn != nil {
			select {
			case <-d.conn.exited:
			case <-time.After(5 * time.Second):
				t.Error("Codex subprocess did not exit")
			}
		}
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	started := time.Now()
	_, err = d.openSession(ctx, home)
	if err == nil {
		t.Fatalf("a signed-out Codex opened a session instead of reporting the login state")
	}
	if !strings.Contains(err.Error(), "codex login") {
		t.Fatalf("unexpected error for a signed-out Codex: %v", err)
	}
	if elapsed := time.Since(started); elapsed > codexAccountCheckTimeout+codexModelListTimeout {
		t.Fatalf("signing out took %s to report", elapsed)
	}
}

func TestCodexStartupShowsStderr(t *testing.T) {
	command, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	d := makeCodexDriver(AgentLaunchSpec{Command: command, Env: map[string]string{fakeAgentEnv: "codex-exit"}}, &fakeHost{})
	defer d.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	_, err = d.openSession(ctx, t.TempDir())
	if err == nil || !strings.Contains(err.Error(), "test configuration is invalid") {
		t.Fatalf("startup failure lost the Codex diagnostic: %v", err)
	}
}

func TestCodexHistoryUsesIndexAndKeepsFallbackCursor(t *testing.T) {
	command, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct{ mode, id string }{{"current", "indexed"}, {"old", "scanned"}, {"empty", "scanned"}} {
		t.Run(tc.mode, func(t *testing.T) {
			d := makeCodexDriver(AgentLaunchSpec{Command: command, Env: map[string]string{
				fakeAgentEnv: "codex", "WAVE_FAKE_CODEX_HISTORY": tc.mode,
			}}, &fakeHost{})
			defer d.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			list := func(params map[string]any, want string) map[string]any {
				t.Helper()
				value, err := d.listSessions(ctx, params)
				if err != nil {
					t.Fatal(err)
				}
				page := value.(map[string]any)
				sessions := page["sessions"].([]any)
				if len(sessions) != 1 || sessions[0].(map[string]any)["sessionId"] != want {
					t.Fatalf("page = %v, want %s", page, want)
				}
				return page
			}
			first := list(nil, tc.id)
			list(map[string]any{"cursor": first["nextCursor"]}, tc.id+"-2")
		})
	}
}
