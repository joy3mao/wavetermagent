// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

package acp

import (
	"bufio"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// runFakeClaude plays the Claude Code CLI side of the stream-json protocol, using the
// message shapes of the official SDK type definitions. It echoes the control requests it
// received in the assistant text, so the test can assert what the driver sent.
func runFakeClaude() {
	out := bufio.NewWriter(os.Stdout)
	var writeLock sync.Mutex
	send := func(v any) {
		writeLock.Lock()
		defer writeLock.Unlock()
		data, _ := json.Marshal(v)
		out.Write(data)
		out.WriteByte('\n')
		out.Flush()
	}
	streamEvent := func(event map[string]any) {
		send(map[string]any{"type": "stream_event", "uuid": "u", "session_id": "s", "event": event})
	}
	argv := strings.Join(os.Args[1:], " ")
	var controlLog []string
	permission := make(chan map[string]any, 1)
	reader := bufio.NewReader(os.Stdin)
	for {
		line, err := reader.ReadBytes('\n')
		if err != nil {
			return
		}
		var msg map[string]any
		if json.Unmarshal(line, &msg) != nil {
			continue
		}
		switch msg["type"] {
		case "control_request":
			request := msg["request"].(map[string]any)
			encoded, _ := json.Marshal(request)
			controlLog = append(controlLog, string(encoded))
			response := map[string]any{}
			switch request["subtype"] {
			case "initialize":
				response = map[string]any{
					"commands": []any{map[string]any{"name": "compact", "description": "Compact", "argumentHint": "[focus]"}},
					"models": []any{
						map[string]any{"value": "default", "displayName": "Default", "description": "d", "supportsEffort": true,
							"supportsAutoMode": true, "supportedEffortLevels": []any{"low", "high"}},
						map[string]any{"value": "haiku", "displayName": "Haiku", "description": "h"},
					},
				}
			case "get_context_usage":
				response = map[string]any{"totalTokens": 1234.0, "maxTokens": 200000.0, "percentage": 1.0}
			}
			send(map[string]any{"type": "control_response", "response": map[string]any{"subtype": "success", "request_id": msg["request_id"], "response": response}})
		case "control_response":
			response := msg["response"].(map[string]any)
			permission <- response["response"].(map[string]any)
		case "user":
			seen := strings.Join(controlLog, " ")
			go func() {
				text := "argv: " + argv + " controls: " + seen
				send(map[string]any{"type": "system", "subtype": "init", "session_id": "s", "model": "m", "permissionMode": "default"})
				streamEvent(map[string]any{"type": "message_start", "message": map[string]any{"id": "msg1"}})
				streamEvent(map[string]any{"type": "content_block_delta", "index": 0, "delta": map[string]any{"type": "thinking_delta", "thinking": "hmm"}})
				streamEvent(map[string]any{"type": "content_block_delta", "index": 1, "delta": map[string]any{"type": "text_delta", "text": text}})
				streamEvent(map[string]any{"type": "content_block_start", "index": 2, "content_block": map[string]any{"type": "tool_use", "id": "t1", "name": "Edit"}})
				input := map[string]any{"file_path": "/tmp/a.txt", "old_string": "a", "new_string": "b"}
				send(map[string]any{"type": "assistant", "session_id": "s", "message": map[string]any{
					"id": "msg1", "usage": map[string]any{"input_tokens": 100.0, "output_tokens": 20.0},
					"content": []any{
						map[string]any{"type": "text", "text": text},
						map[string]any{"type": "tool_use", "id": "t1", "name": "Edit", "input": input},
					}}})
				send(map[string]any{"type": "control_request", "request_id": "cli_1", "request": map[string]any{
					"subtype": "can_use_tool", "tool_name": "Edit", "input": input, "tool_use_id": "t1",
					"permission_suggestions": []any{map[string]any{"type": "addRules"}}}})
				decision := <-permission
				encoded, _ := json.Marshal(decision)
				send(map[string]any{"type": "user", "session_id": "s", "message": map[string]any{"role": "user", "content": []any{
					map[string]any{"type": "tool_result", "tool_use_id": "t1", "content": string(encoded)}}}})
				send(map[string]any{"type": "result", "subtype": "success", "is_error": false, "session_id": "s", "result": "done", "total_cost_usd": 0.5})
			}()
		}
	}
}

type fakeHost struct {
	lock     sync.Mutex
	updates  []map[string]any
	requests []string
}

func (h *fakeHost) HandleNotification(method string, params json.RawMessage) {
	var p struct {
		Update map[string]any `json:"update"`
	}
	json.Unmarshal(params, &p)
	h.lock.Lock()
	defer h.lock.Unlock()
	h.updates = append(h.updates, p.Update)
}

func (h *fakeHost) HandleRequest(ctx context.Context, method string, params json.RawMessage) (any, *RpcError) {
	h.lock.Lock()
	h.requests = append(h.requests, method+" "+string(params))
	h.lock.Unlock()
	return map[string]any{"outcome": map[string]any{"outcome": "selected", "optionId": "allow_always"}}, nil
}

func (h *fakeHost) LogStderr(line string) {}

func (h *fakeHost) byKind(kind string) []map[string]any {
	h.lock.Lock()
	defer h.lock.Unlock()
	var out []map[string]any
	for _, u := range h.updates {
		if u["sessionUpdate"] == kind {
			out = append(out, u)
		}
	}
	return out
}

func (h *fakeHost) waitForKind(t *testing.T, kind string) map[string]any {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if found := h.byKind(kind); len(found) > 0 {
			return found[len(found)-1]
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("no %s update arrived", kind)
	return nil
}

func chunkText(updates []map[string]any) string {
	text := ""
	for _, u := range updates {
		text += strField(u["content"].(map[string]any), "text")
	}
	return text
}

func optionById(options any, id string) map[string]any {
	list, _ := options.([]any)
	for _, o := range list {
		if option, ok := o.(map[string]any); ok && option["id"] == id {
			return option
		}
	}
	return nil
}

func TestClaudeDriverTurn(t *testing.T) {
	host := &fakeHost{}
	driver := makeClaudeDriver(AgentLaunchSpec{Command: os.Args[0], Args: []string{"--extra"}, Env: map[string]string{fakeAgentEnv: "claude"}}, host)
	defer driver.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	var newRsp map[string]any
	if err := driver.Call(ctx, MethodSessionNew, map[string]any{"cwd": t.TempDir()}, &newRsp); err != nil {
		t.Fatalf("session/new: %v", err)
	}
	sessionId := strField(newRsp, "sessionId")
	if sessionId == "" || newRsp["modes"] == nil {
		t.Fatalf("incomplete session state: %v", newRsp)
	}
	// one model supports auto mode, so Auto is offered between Plan and Bypass Permissions
	var modeIds []string
	for _, m := range newRsp["modes"].(map[string]any)["availableModes"].([]any) {
		modeIds = append(modeIds, strField(m.(map[string]any), "id"))
	}
	if strings.Join(modeIds, ",") != "default,acceptEdits,plan,auto,bypassPermissions" {
		t.Errorf("modes = %v", modeIds)
	}
	// the first model supports effort levels, so the thinking option comes with the model option
	modelOption := optionById(newRsp["configOptions"], "model")
	effortOption := optionById(newRsp["configOptions"], "effort")
	if modelOption == nil || modelOption["category"] != "model" || len(modelOption["options"].([]any)) != 2 {
		t.Fatalf("model option: %v", modelOption)
	}
	if effortOption == nil || effortOption["category"] != "thought_level" || len(effortOption["options"].([]any)) != 3 {
		t.Fatalf("effort option: %v", effortOption)
	}
	commands := host.byKind("available_commands_update")
	if len(commands) != 1 {
		t.Fatalf("expected one commands update, got %d", len(commands))
	}
	command := commands[0]["availableCommands"].([]any)[0].(map[string]any)
	if command["name"] != "compact" || command["input"].(map[string]any)["hint"] != "[focus]" {
		t.Errorf("command: %v", command)
	}

	// thinking effort and mode go out as control requests before the turn
	var effortRsp map[string]any
	if err := driver.Call(ctx, MethodSessionSetConfigOption, map[string]any{"configId": "effort", "value": "high"}, &effortRsp); err != nil {
		t.Fatalf("set effort: %v", err)
	}
	if optionById(effortRsp["configOptions"], "effort")["currentValue"] != "high" {
		t.Errorf("effort not updated: %v", effortRsp)
	}
	if err := driver.Call(ctx, MethodSessionSetMode, map[string]any{"modeId": "plan"}, nil); err != nil {
		t.Fatalf("set mode: %v", err)
	}

	var promptRsp SessionPromptResponse
	prompt := []any{map[string]any{"type": "text", "text": "hi"}}
	if err := driver.Call(ctx, MethodSessionPrompt, map[string]any{"sessionId": sessionId, "prompt": prompt}, &promptRsp); err != nil {
		t.Fatalf("session/prompt: %v", err)
	}
	if promptRsp.StopReason != StopReasonEndTurn {
		t.Fatalf("stop reason %q", promptRsp.StopReason)
	}

	text := chunkText(host.byKind("agent_message_chunk"))
	for _, want := range []string{"--output-format stream-json", "--input-format stream-json", "--include-partial-messages",
		"--permission-prompt-tool stdio", "--session-id=" + sessionId, "--extra",
		`"settings":{"effortLevel":"high"},"subtype":"apply_flag_settings"`, `"mode":"plan","subtype":"set_permission_mode"`} {
		if !strings.Contains(text, want) {
			t.Errorf("CLI did not receive %q: %s", want, text)
		}
	}
	// streamed text must appear exactly once, although the full assistant message repeats it
	if strings.Count(text, "argv: ") != 1 {
		t.Errorf("assistant text duplicated: %q", text)
	}
	if thought := chunkText(host.byKind("agent_thought_chunk")); thought != "hmm" {
		t.Errorf("thought = %q", thought)
	}

	calls := host.byKind("tool_call")
	if len(calls) != 2 || calls[1]["kind"] != "edit" || calls[1]["title"] != "Edit a.txt" {
		t.Fatalf("unexpected tool calls: %v", calls)
	}
	diff := calls[1]["content"].([]any)[0].(map[string]any)
	if diff["type"] != "diff" || diff["oldText"] != "a" || diff["newText"] != "b" {
		t.Errorf("unexpected diff: %v", diff)
	}
	if len(host.requests) != 1 || !strings.HasPrefix(host.requests[0], MethodSessionRequestPermission) || !strings.Contains(host.requests[0], "allow_always") {
		t.Fatalf("unexpected permission requests: %v", host.requests)
	}
	results := host.byKind("tool_call_update")
	if len(results) != 1 || results[0]["status"] != "completed" || results[0]["content"] != nil {
		t.Fatalf("unexpected tool result: %v", results)
	}

	// the context window comes from the CLI's own count, not from summed turn usage
	usage := host.waitForKind(t, "usage_update")
	if usage["used"] != 1234.0 || usage["size"] != 200000.0 {
		t.Fatalf("unexpected usage: %v", usage)
	}

	// switching to a model without effort levels drops the thinking option and resets the pinned level
	var modelRsp map[string]any
	if err := driver.Call(ctx, MethodSessionSetConfigOption, map[string]any{"configId": "model", "value": "haiku"}, &modelRsp); err != nil {
		t.Fatalf("set model: %v", err)
	}
	if optionById(modelRsp["configOptions"], "model")["currentValue"] != "haiku" {
		t.Errorf("model not updated: %v", modelRsp)
	}
	if optionById(modelRsp["configOptions"], "effort") != nil {
		t.Errorf("thinking option should disappear for a model without effort levels: %v", modelRsp)
	}
	if driver.effort != claudeDefaultValue {
		t.Errorf("effort should reset, got %q", driver.effort)
	}
}

func TestClaudeAutoModeAvailability(t *testing.T) {
	modeIds := func(d *claudeDriver) string {
		var ids []string
		for _, m := range d.modesLocked() {
			ids = append(ids, strField(m.(map[string]any), "id"))
		}
		return strings.Join(ids, ",")
	}
	driver := makeClaudeDriver(AgentLaunchSpec{}, &fakeHost{})
	if !strings.Contains(modeIds(driver), "auto") {
		t.Errorf("Auto must be offered while the models are unknown: %s", modeIds(driver))
	}
	driver.models = []claudeModel{{value: "a"}, {value: "b"}}
	if strings.Contains(modeIds(driver), "auto") {
		t.Errorf("Auto must be left out when no model supports it: %s", modeIds(driver))
	}
	driver.mode = claudeAutoModeId
	if !strings.Contains(modeIds(driver), "auto") {
		t.Errorf("Auto must stay listed while it is the current mode: %s", modeIds(driver))
	}
}

func TestClaudePermissionDecisions(t *testing.T) {
	host := &fakeHost{}
	driver := makeClaudeDriver(AgentLaunchSpec{}, host)
	input := map[string]any{"command": "ls"}
	request := map[string]any{"tool_name": "Bash", "tool_use_id": "t", "permission_suggestions": []any{map[string]any{"type": "addRules"}}}
	allowed := driver.requestToolPermission(request, input)
	if allowed["behavior"] != "allow" || allowed["updatedPermissions"] == nil || allowed["updatedInput"] == nil {
		t.Errorf("allow_always decision: %v", allowed)
	}
}

func TestClaudeTranslate(t *testing.T) {
	if got := claudeToolTitle("Bash", map[string]any{"command": "ls -la\necho x"}); got != "Bash ls -la" {
		t.Errorf("title = %q", got)
	}
	failed := claudeToolResult("t", "Bash", []any{map[string]any{"type": "text", "text": "boom"}}, true)
	if failed["status"] != "failed" || failed["content"] == nil {
		t.Errorf("failed result: %v", failed)
	}
	plan := claudePlanFromTodos(map[string]any{"todos": []any{map[string]any{"content": "a", "status": "in_progress"}, map[string]any{"content": "b", "status": "weird"}}})
	entries := plan["entries"].([]any)
	if entries[0].(map[string]any)["status"] != "in_progress" || entries[1].(map[string]any)["status"] != "pending" {
		t.Errorf("plan entries: %v", entries)
	}
	content := claudePromptContent([]any{
		map[string]any{"type": "text", "text": "look"},
		map[string]any{"type": "image", "mimeType": "image/png", "data": "AAAA"},
		map[string]any{"type": "resource_link", "uri": "file:///tmp/x.go", "name": "x.go"},
	})
	image := content[1].(map[string]any)["source"].(map[string]any)
	if len(content) != 3 || image["media_type"] != "image/png" || content[2].(map[string]any)["text"] != "@/tmp/x.go" {
		t.Errorf("prompt content: %v", content)
	}
}

func TestClaudeTranscripts(t *testing.T) {
	configDir := t.TempDir()
	t.Setenv("CLAUDE_CONFIG_DIR", configDir)
	cwd := "/Users/me/my.proj"
	projectDir := filepath.Join(configDir, "projects", "-Users-me-my-proj")
	if claudeProjectDir(cwd) != projectDir {
		t.Fatalf("project dir = %s", claudeProjectDir(cwd))
	}
	os.MkdirAll(projectDir, 0755)
	otherDir := filepath.Join(configDir, "projects", "-other")
	os.MkdirAll(otherDir, 0755)
	lines := []string{
		`{"type":"user","uuid":"u0","isMeta":true,"cwd":"/Users/me/my.proj","message":{"role":"user","content":"meta"}}`,
		`{"type":"user","uuid":"u1","message":{"role":"user","content":"<command-name>/clear</command-name>"}}`,
		`{"type":"user","uuid":"u2","message":{"role":"user","content":"fix the bug"}}`,
		`{"type":"assistant","uuid":"a1","message":{"role":"assistant","content":[{"type":"thinking","thinking":"plan"},{"type":"text","text":"on it"},{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"/tmp/a.go"}}]}}`,
		`{"type":"user","uuid":"u3","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"package a","is_error":false}]}}`,
		`{"type":"assistant","uuid":"a2","isSidechain":true,"message":{"role":"assistant","content":[{"type":"text","text":"subagent"}]}}`,
		`{"type":"ai-title","aiTitle":"Bug fix","sessionId":"sess1"}`,
	}
	os.WriteFile(filepath.Join(projectDir, "sess1.jsonl"), []byte(strings.Join(lines, "\n")+"\n"), 0644)
	os.WriteFile(filepath.Join(projectDir, "sess2.jsonl"), []byte(lines[2]+"\n"), 0644)
	os.WriteFile(filepath.Join(otherDir, "sess3.jsonl"), []byte(`{"type":"user","uuid":"x","cwd":"/other","message":{"role":"user","content":"elsewhere"}}`+"\n"), 0644)

	sessions := claudeListSessions(cwd)
	if len(sessions) != 2 {
		t.Fatalf("sessions: %v", sessions)
	}
	titles := map[string]string{}
	for _, s := range sessions {
		titles[strField(s.(map[string]any), "sessionId")] = strField(s.(map[string]any), "title")
	}
	if titles["sess1"] != "Bug fix" || titles["sess2"] != "fix the bug" {
		t.Errorf("titles: %v", titles)
	}

	// without a directory the list spans every project, and each session reports its own directory
	all := claudeListSessions("")
	cwds := map[string]string{}
	for _, s := range all {
		cwds[strField(s.(map[string]any), "sessionId")] = strField(s.(map[string]any), "cwd")
	}
	if len(all) != 3 || cwds["sess3"] != "/other" || cwds["sess1"] != "/Users/me/my.proj" {
		t.Errorf("all sessions: %v", cwds)
	}

	// deleting removes the transcript and its side directory, and refuses ids that are not plain ids
	sideDir := filepath.Join(projectDir, "sess2")
	os.MkdirAll(filepath.Join(sideDir, "subagents"), 0755)
	if err := claudeDeleteSession("../sess1", cwd); err == nil {
		t.Errorf("a path-like session id must be rejected")
	}
	if err := claudeDeleteSession("sess2", "/some/other/dir"); err != nil {
		t.Errorf("delete: %v", err)
	}
	if _, err := os.Stat(filepath.Join(projectDir, "sess2.jsonl")); !os.IsNotExist(err) {
		t.Errorf("transcript still exists")
	}
	if _, err := os.Stat(sideDir); !os.IsNotExist(err) {
		t.Errorf("side directory still exists")
	}
	if _, err := os.Stat(filepath.Join(projectDir, "sess1.jsonl")); err != nil {
		t.Errorf("another session was removed: %v", err)
	}
	if claudeDeleteSession("sess2", cwd) == nil {
		t.Errorf("deleting a missing session must fail")
	}

	var kinds []string
	err := claudeReplayTranscript(claudeTranscriptPath("sess1", cwd), func(update map[string]any) {
		kinds = append(kinds, strField(update, "sessionUpdate"))
	})
	want := "user_message_chunk,agent_thought_chunk,agent_message_chunk,tool_call,tool_call_update"
	if err != nil || strings.Join(kinds, ",") != want {
		t.Errorf("replay = %v (%v)", kinds, err)
	}
}

func TestClaudeSubscriptionLimits(t *testing.T) {
	var response map[string]any
	err := json.Unmarshal([]byte(`{"rate_limits":{"limits":[
		{"kind":"session","percent":4,"resets_at":"2026-11-30T12:00:00Z"},
		{"kind":"weekly_all","percent":36},
		{"kind":"weekly_scoped","percent":15,"scope":{"model":{"display_name":"Sonnet"}}},
		{"kind":"weekly_all","percent":null}
	]}}`), &response)
	if err != nil {
		t.Fatal(err)
	}
	limits, ok := claudeUsageLimits(response)
	if !ok || limits.Primary.UsedPercent != 4 || limits.Primary.ResetsAt == 0 ||
		limits.Secondary.UsedPercent != 36 || len(limits.Additional) != 1 || limits.Additional[0].Label != "Sonnet" {
		t.Fatalf("unexpected parsed quota: %+v", limits)
	}

	host := &fakeHost{}
	driver := makeClaudeDriver(AgentLaunchSpec{}, host)
	proc := &claudeProc{}
	driver.setSession(proc, "fixture", "")
	driver.rateLimits = limits
	driver.updateClaudeRateLimits(proc, map[string]any{"rate_limit_info": map[string]any{
		"rateLimitType": "five_hour", "utilization": 0.07,
	}})
	updates := host.byKind("rate_limits_update")
	if len(updates) != 1 || driver.rateLimits.Primary.UsedPercent != 7 ||
		driver.rateLimits.Secondary.UsedPercent != 36 || len(driver.rateLimits.Additional) != 1 {
		t.Fatalf("rate update did not merge into the account: %+v", updates)
	}
}

func TestNativeSessionWorkspaceNotifications(t *testing.T) {
	host := &fakeHost{}
	claude := makeClaudeDriver(AgentLaunchSpec{}, host)
	proc := &claudeProc{}
	claude.setSession(proc, "active", "/old")
	init := map[string]any{"type": "system", "subtype": "init", "cwd": "/claude"}
	claude.handleSystem(&claudeProc{}, init)
	claude.handleSystem(proc, init)
	codex := makeCodexDriver(AgentLaunchSpec{}, host)
	codex.sessionId = "active"
	codex.HandleNotification("thread/settings/updated", json.RawMessage(`{"threadId":"active","threadSettings":{"cwd":"/codex"}}`))
	codex.HandleNotification("thread/settings/updated", json.RawMessage(`{"threadId":"other","threadSettings":{"cwd":"/other"}}`))
	updates := host.byKind("session_info_update")
	if len(updates) != 2 || updates[0]["cwd"] != "/claude" || updates[1]["cwd"] != "/codex" || claude.sessionState()["cwd"] != "/claude" || codex.cwd != "/codex" {
		t.Fatalf("workspace updates: %v", updates)
	}
}

func TestClaudeLargeTranscriptSummaryReadsHeadAndTail(t *testing.T) {
	path := filepath.Join(t.TempDir(), "long.jsonl")
	head := `{"type":"user","cwd":"C:/work","message":{"content":"first prompt"}}` + "\r\n"
	long := `{"type":"assistant","message":{"content":"` + strings.Repeat("x", 3*claudeSummaryBytes) + `"}}` + "\r\n"
	tail := `{"type":"ai-title","aiTitle":"Latest title"}` + "\r\n"
	for _, tc := range []struct{ data, title string }{
		{head + long + tail, "Latest title"},
		{head + long, "first prompt"},
	} {
		if err := os.WriteFile(path, []byte(tc.data), 0600); err != nil {
			t.Fatal(err)
		}
		got := summarizeClaudeSession(path, int64(len(tc.data)))
		if got.title != tc.title || got.cwd != "C:/work" {
			t.Fatalf("summary = %+v", got)
		}
	}
}
