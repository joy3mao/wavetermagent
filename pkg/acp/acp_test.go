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

	"github.com/wavetermdev/waveterm/pkg/wps"
)

const fakeAgentEnv = "WAVE_ACP_FAKE_AGENT"

// The test binary doubles as the agent process: with fakeAgentEnv set it speaks ACP on stdio.
func TestMain(m *testing.M) {
	switch os.Getenv(fakeAgentEnv) {
	case "1":
		runFakeAgent()
		return
	case "echo":
		os.Stdout.WriteString("term-output")
		return
	case "codex-exit":
		os.Stderr.WriteString("Codex startup failed: test configuration is invalid")
		os.Exit(23)
	case "codex":
		runFakeCodex()
		return
	case "claude":
		runFakeClaude()
		return
	}
	os.Exit(m.Run())
}

type fakeAgent struct {
	out     *bufio.Writer
	lock    sync.Mutex
	nextId  int
	pending map[int]chan json.RawMessage
}

func (a *fakeAgent) send(v any) {
	a.lock.Lock()
	defer a.lock.Unlock()
	data, _ := json.Marshal(v)
	a.out.Write(data)
	a.out.WriteByte('\n')
	a.out.Flush()
}

func (a *fakeAgent) register() (int, chan json.RawMessage) {
	a.lock.Lock()
	defer a.lock.Unlock()
	a.nextId++
	ch := make(chan json.RawMessage, 1)
	a.pending[a.nextId] = ch
	return a.nextId, ch
}

func (a *fakeAgent) resolve(id int, result json.RawMessage) {
	a.lock.Lock()
	defer a.lock.Unlock()
	if ch, ok := a.pending[id]; ok {
		delete(a.pending, id)
		ch <- result
	}
}

func (a *fakeAgent) request(method string, params any) json.RawMessage {
	id, ch := a.register()
	a.send(map[string]any{"jsonrpc": "2.0", "id": id, "method": method, "params": params})
	return <-ch
}

func (a *fakeAgent) update(update map[string]any) {
	a.send(map[string]any{"jsonrpc": "2.0", "method": MethodSessionUpdate, "params": map[string]any{"sessionId": "s1", "update": update}})
}

// One prompt turn that exercises every client-side method.
func (a *fakeAgent) prompt(id json.RawMessage, dir string) {
	a.update(map[string]any{"sessionUpdate": "agent_message_chunk", "content": map[string]any{"type": "text", "text": "hello"}})
	path := filepath.Join(dir, "sub", "out.txt")
	a.request(MethodFsWriteTextFile, map[string]any{"sessionId": "s1", "path": path, "content": "l1\nl2\nl3\n"})
	readRsp := a.request(MethodFsReadTextFile, map[string]any{"sessionId": "s1", "path": path, "line": 2, "limit": 1})
	termRsp := a.request(MethodTerminalCreate, map[string]any{"sessionId": "s1", "command": os.Args[0], "args": []string{"-test.run=^$"}, "env": []map[string]string{{"name": fakeAgentEnv, "value": "echo"}}})
	var term TerminalCreateResponse
	json.Unmarshal(termRsp, &term)
	exitRsp := a.request(MethodTerminalWaitForExit, map[string]any{"sessionId": "s1", "terminalId": term.TerminalId})
	outRsp := a.request(MethodTerminalOutput, map[string]any{"sessionId": "s1", "terminalId": term.TerminalId})
	a.request(MethodTerminalRelease, map[string]any{"sessionId": "s1", "terminalId": term.TerminalId})
	permRsp := a.request(MethodSessionRequestPermission, map[string]any{"sessionId": "s1", "toolCall": map[string]any{"toolCallId": "t1"}, "options": []map[string]any{{"optionId": "ok", "name": "Allow", "kind": "allow_once"}}})
	a.update(map[string]any{"sessionUpdate": "agent_message_chunk", "content": map[string]any{"type": "text", "text": string(readRsp) + "|" + string(exitRsp) + "|" + string(outRsp) + "|" + string(permRsp)}})
	a.send(map[string]any{"jsonrpc": "2.0", "id": id, "result": map[string]any{"stopReason": StopReasonEndTurn}})
}

func runFakeAgent() {
	agent := &fakeAgent{out: bufio.NewWriter(os.Stdout), pending: make(map[int]chan json.RawMessage)}
	dir := os.Getenv("WAVE_ACP_FAKE_DIR")
	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 64*1024), 1024*1024)
	for scanner.Scan() {
		var msg rpcMessage
		if err := json.Unmarshal(scanner.Bytes(), &msg); err != nil {
			continue
		}
		if msg.Method == "" {
			var id int
			json.Unmarshal(msg.ID, &id)
			agent.resolve(id, msg.Result)
			continue
		}
		switch msg.Method {
		case MethodInitialize:
			agent.send(map[string]any{"jsonrpc": "2.0", "id": msg.ID, "result": map[string]any{"protocolVersion": 1, "agentCapabilities": map[string]any{"loadSession": true}, "agentInfo": map[string]any{"name": "fake"}}})
		case MethodSessionNew:
			agent.send(map[string]any{"jsonrpc": "2.0", "id": msg.ID, "result": map[string]any{"sessionId": "s1"}})
		case MethodSessionPrompt:
			go agent.prompt(msg.ID, dir)
		case "session/bogus":
			agent.send(map[string]any{"jsonrpc": "2.0", "id": msg.ID, "error": map[string]any{"code": ErrCodeAuthRequired, "message": "auth required"}})
		}
	}
}

func collectEvents(t *testing.T, connId string) (func(kind string) AcpEvent, func()) {
	t.Helper()
	events := make(chan AcpEvent, 64)
	client := &testWpsClient{events: events}
	wps.Broker.SetClient(client)
	wps.Broker.Subscribe("test-route", wps.SubscriptionRequest{Event: wps.Event_AcpUpdate, Scopes: []string{connId}})
	next := func(kind string) AcpEvent {
		t.Helper()
		deadline := time.After(20 * time.Second)
		for {
			select {
			case ev := <-events:
				if ev.Kind == kind {
					return ev
				}
			case <-deadline:
				t.Fatalf("timeout waiting for %s event", kind)
			}
		}
	}
	return next, func() { wps.Broker.UnsubscribeAll("test-route") }
}

type testWpsClient struct {
	events chan AcpEvent
}

func (c *testWpsClient) SendEvent(routeId string, event wps.WaveEvent) {
	if ev, ok := event.Data.(AcpEvent); ok {
		c.events <- ev
	}
}

func TestAcpRoundTrip(t *testing.T) {
	dir := t.TempDir()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	conn, err := GetManager().Connect(ctx, AgentLaunchSpec{
		AgentId: "fake",
		Command: os.Args[0],
		Args:    []string{"-test.run=^$"},
		Env:     map[string]string{fakeAgentEnv: "1", "WAVE_ACP_FAKE_DIR": dir},
	})
	if err != nil {
		t.Fatalf("connect: %v", err)
	}
	defer conn.Close()
	if !strings.Contains(string(conn.Capabilities()), "loadSession") {
		t.Fatalf("capabilities not captured: %s", conn.Capabilities())
	}
	next, unsubscribe := collectEvents(t, conn.ConnId)
	defer unsubscribe()

	var newRsp SessionNewResponse
	if err := conn.Call(ctx, MethodSessionNew, SessionNewRequest{Cwd: dir, McpServers: []any{}}, &newRsp); err != nil || newRsp.SessionId != "s1" {
		t.Fatalf("session/new: %v %+v", err, newRsp)
	}
	err = conn.Call(ctx, "session/bogus", map[string]any{}, nil)
	if err == nil || !strings.Contains(err.Error(), "acp error -32000") {
		t.Fatalf("expected coded rpc error, got %v", err)
	}

	done := make(chan SessionPromptResponse, 1)
	go func() {
		var rsp SessionPromptResponse
		conn.Call(ctx, MethodSessionPrompt, map[string]any{"sessionId": "s1", "prompt": []any{}}, &rsp)
		done <- rsp
	}()
	first := next(EventKindSessionUpdate)
	if !strings.Contains(string(first.Payload.(json.RawMessage)), "hello") {
		t.Fatalf("unexpected first update: %s", first.Payload)
	}
	req := next(EventKindRequest)
	if req.Method != MethodSessionRequestPermission || req.SessionId != "s1" {
		t.Fatalf("unexpected request event: %+v", req)
	}
	if err := conn.RespondRequest(req.RequestId, map[string]any{"outcome": map[string]any{"outcome": "selected", "optionId": "ok"}}); err != nil {
		t.Fatalf("respond: %v", err)
	}
	var summaryUpdate struct {
		Content struct {
			Text string `json:"text"`
		} `json:"content"`
	}
	json.Unmarshal(next(EventKindSessionUpdate).Payload.(json.RawMessage), &summaryUpdate)
	summary := summaryUpdate.Content.Text
	for _, want := range []string{`"content":"l2\n"`, `"exitCode":0`, "term-output", `"optionId":"ok"`} {
		if !strings.Contains(summary, want) {
			t.Errorf("summary missing %q: %s", want, summary)
		}
	}
	if rsp := <-done; rsp.StopReason != StopReasonEndTurn {
		t.Fatalf("stop reason: %+v", rsp)
	}
	written, _ := os.ReadFile(filepath.Join(dir, "sub", "out.txt"))
	if string(written) != "l1\nl2\nl3\n" {
		t.Fatalf("file content: %q", written)
	}
}

func TestSliceLines(t *testing.T) {
	content := "a\nb\nc\n"
	cases := []struct {
		line, limit int
		want        string
	}{{0, 0, content}, {2, 0, "b\nc\n"}, {2, 1, "b\n"}, {1, 2, "a\nb\n"}, {9, 1, ""}}
	for _, c := range cases {
		if got := sliceLines(content, c.line, c.limit); got != c.want {
			t.Errorf("sliceLines(%d,%d)=%q want %q", c.line, c.limit, got, c.want)
		}
	}
}

func TestAgentEnableRule(t *testing.T) {
	yes, no := true, false
	cases := []struct {
		kind      string
		explicit  *bool
		installed bool
		want      bool
	}{
		{AgentKindAcp, nil, false, true},
		{AgentKindAcp, &no, true, false},
		{AgentKindClaude, nil, true, true},
		{AgentKindClaude, nil, false, false},
		{AgentKindClaude, &yes, false, true},
		{AgentKindClaude, &no, true, false},
	}
	for _, c := range cases {
		if got := AgentEnabled(c.kind, c.explicit, c.installed); got != c.want {
			t.Errorf("AgentEnabled(%s, %v, %v) = %v, want %v", c.kind, c.explicit, c.installed, got, c.want)
		}
	}
	if AgentCommand(AgentKindClaude, "") != "claude" || AgentCommand(AgentKindAcp, "") != "" || AgentCommand(AgentKindClaude, "/x/claude") != "/x/claude" {
		t.Errorf("AgentCommand defaults are wrong")
	}
	if !CommandExists(os.Args[0]) || CommandExists(filepath.Join(t.TempDir(), "missing")) || CommandExists("") || CommandExists(t.TempDir()) {
		t.Errorf("CommandExists is wrong for a path")
	}
}

func TestWorkspaceDeletionClosesOnlyOwnedAgents(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	connect := func(tab string) *Connection {
		t.Helper()
		c, err := GetManager().Connect(ctx, AgentLaunchSpec{
			TabId: tab, AgentId: "fake", Command: os.Args[0],
			Args: []string{"-test.run=^$"}, Env: map[string]string{fakeAgentEnv: "1"},
		})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(c.Close)
		return c
	}
	first, second, other := connect("closing"), connect("also-closing"), connect("open")
	release := GetManager().PreventTabConnections([]string{"closing", "also-closing"})
	defer release()
	if _, err := GetManager().Connect(ctx, AgentLaunchSpec{TabId: "closing"}); err == nil || !strings.Contains(err.Error(), "agent tab is closing") {
		t.Fatalf("connection should be blocked during workspace deletion: %v", err)
	}
	for _, c := range []*Connection{first, second} {
		select {
		case <-c.driver.Done():
		case <-ctx.Done():
			t.Fatal("agent still connected", c.ConnId)
		}
	}
	select {
	case <-other.driver.Done():
		t.Fatal("closed another tab's agent")
	default:
	}
}
