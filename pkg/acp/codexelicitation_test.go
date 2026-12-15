// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

package acp

import (
	"context"
	"encoding/json"
	"testing"
)

func TestCodexMcpApprovalRoundTrip(t *testing.T) {
	conn := &Connection{ConnId: "codex-approval-test", pending: make(map[string]*pendingClientRequest)}
	driver := makeCodexDriver(AgentLaunchSpec{}, conn)
	conn.driver = driver
	driver.sessionId = "thread"
	turnCtx, cancelTurn := context.WithCancel(context.Background())
	defer cancelTurn()
	driver.turns["thread"] = &codexTurn{id: "turn", requestCtx: turnCtx, cancelRequests: cancelTurn}
	nextEvent, unsubscribe := collectEvents(t, conn.ConnId)
	defer unsubscribe()

	request := json.RawMessage(`{"threadId":"thread","turnId":"turn","questions":[{"id":"approval","question":"Allow the lookup?","options":[{"label":"Accept","description":"Run the lookup"},{"label":"Decline","description":"Skip it"}]}]}`)
	resultCh := make(chan any, 1)
	go func() {
		result, _ := driver.HandleRequest(context.Background(), "item/tool/requestUserInput", request)
		resultCh <- result
	}()

	event := nextEvent(EventKindRequest)
	if event.Method != MethodElicitationCreate || event.SessionId != "thread" {
		t.Fatalf("unexpected event: %+v", event)
	}
	form := event.Payload.(map[string]any)
	field := form["requestedSchema"].(map[string]any)["properties"].(map[string]any)["question0"].(map[string]any)
	if field["title"] != "Allow the lookup?" {
		t.Fatalf("unexpected approval question: %v", field)
	}
	if err := conn.RespondRequest(event.RequestId, map[string]any{
		"action": "accept", "content": map[string]any{"question0": "Decline"},
	}); err != nil {
		t.Fatal(err)
	}
	result, _ := json.Marshal(<-resultCh)
	if string(result) != `{"answers":{"approval":{"answers":["Decline"]}}}` {
		t.Fatalf("unexpected Codex response: %s", result)
	}

	mcpRequest := json.RawMessage(`{"threadId":"thread","turnId":"turn","serverName":"example","mode":"form","message":"Confirm the lookup","requestedSchema":{"type":"object","properties":{"confirmed":{"type":"boolean"}}}}`)
	go func() {
		result, _ := driver.HandleRequest(context.Background(), "mcpServer/elicitation/request", mcpRequest)
		resultCh <- result
	}()
	event = nextEvent(EventKindRequest)
	if source := event.Payload.(map[string]any)["source"]; source != "example" {
		t.Fatalf("missing MCP server name: %v", event.Payload)
	}
	if err := conn.RespondRequest(event.RequestId, map[string]any{
		"action": "accept", "content": map[string]any{"confirmed": true},
	}); err != nil {
		t.Fatal(err)
	}
	result, _ = json.Marshal(<-resultCh)
	if string(result) != `{"action":"accept","content":{"confirmed":true}}` {
		t.Fatalf("unexpected elicitation response: %s", result)
	}

	grantRequest := json.RawMessage(`{"threadId":"thread","turnId":"turn","itemId":"permission","reason":"Allow network for lookup","permissions":{"network":{"enabled":true}}}`)
	go func() {
		result, _ := driver.HandleRequest(context.Background(), "item/permissions/requestApproval", grantRequest)
		resultCh <- result
	}()
	event = nextEvent(EventKindRequest)
	if event.Method != MethodSessionRequestPermission {
		t.Fatalf("unexpected approval method: %s", event.Method)
	}
	if err := conn.RespondRequest(event.RequestId, map[string]any{
		"outcome": map[string]any{"outcome": "selected", "optionId": "approve"},
	}); err != nil {
		t.Fatal(err)
	}
	result, _ = json.Marshal(<-resultCh)
	if string(result) != `{"permissions":{"network":{"enabled":true}},"scope":"turn"}` {
		t.Fatalf("unexpected permissions grant: %s", result)
	}

	go func() {
		result, _ := driver.HandleRequest(context.Background(), "mcpServer/elicitation/request", mcpRequest)
		resultCh <- result
	}()
	event = nextEvent(EventKindRequest)
	cancelTurn()
	result, _ = json.Marshal(<-resultCh)
	if string(result) != `{"action":"cancel","content":null}` {
		t.Fatalf("unexpected response after cancellation: %s", result)
	}
	if err := conn.RespondRequest(event.RequestId, map[string]any{"action": "accept"}); err == nil {
		t.Fatal("accepted approval after the turn was cancelled")
	}
}
