// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

package acp

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
)

type codexQuestion struct {
	ID       string `json:"id"`
	Text     string `json:"question"`
	IsOther  bool   `json:"isOther"`
	IsSecret bool   `json:"isSecret"`
	Options  []struct {
		Label       string `json:"label"`
		Description string `json:"description"`
	} `json:"options"`
}

func (d *codexDriver) askClient(ctx context.Context, method, sessionID, turnID string, form map[string]any) map[string]any {
	d.lock.Lock()
	active := sessionID != "" && sessionID == d.sessionId && !d.readOnly
	turn := d.turns[sessionID]
	if turnID != "" && turn == nil {
		active = false
	}
	if turn != nil {
		active = active && !turn.cancelled && (turnID == "" || turn.id == "" || turnID == turn.id)
		ctx = turn.requestCtx
	}
	d.lock.Unlock()
	if !active || ctx.Err() != nil {
		return nil
	}
	form["sessionId"] = sessionID
	payload, err := json.Marshal(form)
	if err != nil {
		return nil
	}
	result, rpcErr := d.host.HandleRequest(ctx, method, payload)
	if rpcErr != nil || ctx.Err() != nil {
		return nil
	}
	response, _ := result.(map[string]any)
	return response
}

func (d *codexDriver) forwardMcpElicitation(ctx context.Context, raw json.RawMessage) (any, *RpcError) {
	var request struct {
		ThreadID   string         `json:"threadId"`
		TurnID     string         `json:"turnId"`
		ServerName string         `json:"serverName"`
		Mode       string         `json:"mode"`
		Message    string         `json:"message"`
		URL        string         `json:"url"`
		Schema     map[string]any `json:"requestedSchema"`
	}
	response := map[string]any{"action": "cancel", "content": nil}
	if err := json.Unmarshal(raw, &request); err != nil {
		return response, nil
	}
	form := map[string]any{"mode": request.Mode, "message": request.Message, "source": request.ServerName}
	switch request.Mode {
	case "form":
		if request.Schema == nil {
			return response, nil
		}
		form["requestedSchema"] = request.Schema
	case "url":
		link, err := url.Parse(request.URL)
		if err != nil || link.Hostname() == "" || (link.Scheme != "https" && link.Scheme != "http") {
			return response, nil
		}
		form["url"] = request.URL
	default:
		return response, nil
	}
	decision := d.askClient(ctx, MethodElicitationCreate, request.ThreadID, request.TurnID, form)
	switch strField(decision, "action") {
	case "accept":
		if request.Mode == "form" {
			content, ok := decision["content"].(map[string]any)
			if !ok {
				return response, nil
			}
			response["content"] = content
		}
		response["action"] = "accept"
	case "decline":
		response["action"] = "decline"
	}
	return response, nil
}

func (d *codexDriver) forwardUserInput(ctx context.Context, raw json.RawMessage) (any, *RpcError) {
	var request struct {
		ThreadID  string          `json:"threadId"`
		TurnID    string          `json:"turnId"`
		Questions []codexQuestion `json:"questions"`
	}
	answers := map[string]any{}
	response := map[string]any{"answers": answers}
	if err := json.Unmarshal(raw, &request); err != nil || len(request.Questions) == 0 {
		return response, nil
	}
	properties := map[string]any{}
	required := []string{}
	for i, question := range request.Questions {
		if question.ID == "" {
			return response, nil
		}
		key := fmt.Sprintf("question%d", i)
		property := map[string]any{"type": "string", "title": question.Text}
		if question.IsSecret {
			property["format"] = "password"
		}
		if len(question.Options) > 0 {
			choices := make([]map[string]string, 0, len(question.Options))
			for _, option := range question.Options {
				title := option.Label
				if option.Description != "" {
					title += " — " + option.Description
				}
				choices = append(choices, map[string]string{"const": option.Label, "title": title})
			}
			property["oneOf"] = choices
		}
		properties[key] = property
		if question.IsOther && len(question.Options) > 0 {
			other := map[string]any{"type": "string", "title": question.Text + " (custom answer)"}
			if question.IsSecret {
				other["format"] = "password"
			}
			properties[key+"_other"] = other
		} else {
			required = append(required, key)
		}
	}
	decision := d.askClient(ctx, MethodElicitationCreate, request.ThreadID, request.TurnID, map[string]any{
		"mode": "form", "source": "Codex",
		"requestedSchema": map[string]any{"type": "object", "properties": properties, "required": required},
	})
	if strField(decision, "action") != "accept" {
		return response, nil
	}
	content, _ := decision["content"].(map[string]any)
	for i, question := range request.Questions {
		key := fmt.Sprintf("question%d", i)
		answer := strField(content, key)
		if other := strField(content, key+"_other"); question.IsOther && other != "" {
			answer = other
		} else if len(question.Options) > 0 {
			valid := false
			for _, option := range question.Options {
				valid = valid || answer == option.Label
			}
			if !valid {
				continue
			}
		}
		if answer != "" {
			answers[question.ID] = map[string]any{"answers": []string{answer}}
		}
	}
	return response, nil
}

func (d *codexDriver) forwardPermissionGrant(ctx context.Context, raw json.RawMessage) (any, *RpcError) {
	var request struct {
		ThreadID    string          `json:"threadId"`
		TurnID      string          `json:"turnId"`
		ItemID      string          `json:"itemId"`
		Reason      string          `json:"reason"`
		Permissions json.RawMessage `json:"permissions"`
	}
	grant := map[string]any{"permissions": map[string]any{}, "scope": "turn"}
	if err := json.Unmarshal(raw, &request); err != nil || request.TurnID == "" {
		return grant, nil
	}
	// Only allow explicit, turn-scoped grants for exactly the permissions shown in the panel.
	var requested map[string]any
	if err := json.Unmarshal(request.Permissions, &requested); err != nil || len(requested) == 0 {
		return grant, nil
	}
	details, err := json.MarshalIndent(requested, "", "  ")
	if err != nil {
		return grant, nil
	}
	decision := d.askClient(ctx, MethodSessionRequestPermission, request.ThreadID, request.TurnID, map[string]any{
		"toolCall": map[string]any{"toolCallId": request.ItemID, "title": "Additional Codex permissions", "kind": "other"},
		"message":  request.Reason, "permissionDetails": string(details),
		"options": []any{
			map[string]any{"optionId": "approve", "name": "Allow for this turn", "kind": "allow_once"},
			map[string]any{"optionId": "decline", "name": "Decline", "kind": "reject_once"},
		},
	})
	outcome, _ := decision["outcome"].(map[string]any)
	if strField(outcome, "outcome") == PermissionOutcomeSelected && strField(outcome, "optionId") == "approve" {
		grant["permissions"] = requested
	}
	return grant, nil
}
