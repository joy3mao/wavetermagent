// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 依赖 Codex App Server 的线程配置和技能列表接口。
// [OUTPUT]: 提供权限选项和技能命令的协议转换。
// [POS]: 在 Codex 线程和 Agent Panel 之间转换选项及技能输入。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

package acp

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
)

const (
	codexPermissionOption = "permissions"
	codexFullAccessPreset = "full-access"
	codexFullAccessMode   = "danger-full-access"
	codexNeverApprove     = "never"
	codexUserReviewer     = "user"
)

type codexPermissionPreset struct {
	id, name, sandbox, approval, reviewer string
}

var codexPermissionPresets = []codexPermissionPreset{
	{"read-only", "Read Only", "readOnly", "on-request", "user"},
	{"auto-accept-edits", "Auto-accept Edits", "workspaceWrite", "on-request", "user"},
	{"auto-review", "Auto Review", "workspaceWrite", "on-request", "auto_review"},
	{codexFullAccessPreset, "Full Access", "dangerFullAccess", codexNeverApprove, codexUserReviewer},
}

func (d *codexDriver) permissionOptionLocked() map[string]any {
	choices := []map[string]string{}
	if d.permissionPreset == "" {
		choices = append(choices, map[string]string{"value": "", "name": "Current configuration"})
	}
	for _, preset := range codexPermissionPresets {
		choice := map[string]string{"value": preset.id, "name": preset.name}
		if preset.id == codexFullAccessPreset {
			choice["description"] = "Runs without the Codex sandbox or approval prompts, subject to Codex policy."
		}
		choices = append(choices, choice)
	}
	return map[string]any{
		"id": codexPermissionOption, "category": "permissions", "type": "select", "name": "Permissions",
		"currentValue": d.permissionPreset, "options": choices,
	}
}

func (d *codexDriver) setPermissions(ctx context.Context, sessionID, value string) (any, error) {
	d.sessionLock.Lock()
	defer d.sessionLock.Unlock()
	d.lock.Lock()
	active := sessionID != "" && sessionID == d.sessionId && !d.readOnly
	d.lock.Unlock()
	if !active {
		return nil, fmt.Errorf("Codex session is not writable")
	}
	for _, preset := range codexPermissionPresets {
		if preset.id != value {
			continue
		}
		params := map[string]any{
			"threadId": sessionID, "sandboxPolicy": map[string]any{"type": preset.sandbox},
			"approvalPolicy": preset.approval, "approvalsReviewer": preset.reviewer,
		}
		if err := d.callSetup(ctx, d.conn, "thread/settings/update", params, nil); err != nil {
			return nil, err
		}
		d.lock.Lock()
		defer d.lock.Unlock()
		d.permissionPreset = value
		return map[string]any{"configOptions": d.configOptionsLocked(d.selections[sessionID])}, nil
	}
	return nil, &RpcError{Code: ErrCodeInvalidParams, Message: "unknown Codex permission preset: " + value}
}

type codexSkill struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Short       string `json:"shortDescription"`
	Path        string `json:"path"`
	Enabled     bool   `json:"enabled"`
}

func (d *codexDriver) listSkills(ctx context.Context, cwd string, reload bool) ([]codexSkill, error) {
	var result struct {
		Data []struct {
			Cwd    string
			Skills []codexSkill
		}
	}
	params := map[string]any{"forceReload": reload}
	if cwd != "" {
		params["cwds"] = []string{cwd}
	}
	callCtx, cancel := context.WithTimeout(ctx, codexAccountCheckTimeout)
	defer cancel()
	if err := d.conn.Call(callCtx, "skills/list", params, &result); err != nil {
		return nil, fmt.Errorf("codex skills/list: %w", err)
	}
	if len(result.Data) == 0 {
		return nil, nil
	}
	skills := []codexSkill{}
	seen := map[string]bool{}
	for _, skill := range result.Data[0].Skills {
		if skill.Enabled && skill.Path != "" && len(strings.Fields(skill.Name)) == 1 &&
			strings.TrimSpace(skill.Name) == skill.Name && !seen[skill.Name] {
			seen[skill.Name] = true
			skills = append(skills, skill)
		}
	}
	return skills, nil
}

func codexAvailableCommands(skills []codexSkill) []any {
	commands := append([]any{}, codexCommands...)
	for _, skill := range skills {
		description := skill.Short
		if description == "" {
			description = skill.Description
		}
		commands = append(commands, map[string]string{"name": "$" + skill.Name, "description": description})
	}
	return commands
}

func (d *codexDriver) withSkillInput(sessionID string, input []any) ([]any, error) {
	d.lock.Lock()
	var skills []codexSkill
	if sessionID == d.sessionId {
		skills = d.skills
	}
	d.lock.Unlock()
	var selected []any
	for _, raw := range input {
		item, _ := raw.(map[string]any)
		if strField(item, "type") != "text" {
			continue
		}
		text := strings.TrimLeft(strField(item, "text"), " \t\r\n")
		if !strings.HasPrefix(text, "/$") {
			continue
		}
		name := strings.TrimPrefix(strings.Fields(text)[0], "/$")
		found := false
		for _, skill := range skills {
			if skill.Name == name {
				item["text"] = text[1:]
				selected = append(selected, map[string]any{"type": "skill", "name": name, "path": skill.Path})
				found = true
				break
			}
		}
		if !found {
			return nil, fmt.Errorf("Codex skill %q is unavailable in this workspace; run /skills to refresh", name)
		}
	}
	return append(input, selected...), nil
}

func (d *codexDriver) mcpStatus(ctx context.Context, sessionID string) (string, error) {
	params := map[string]any{"threadId": sessionID, "detail": "toolsAndAuthOnly"}
	var lines []string
	for {
		var response struct {
			Data []struct {
				Name       string
				AuthStatus string
				Tools      map[string]json.RawMessage
			}
			NextCursor string
		}
		if err := d.callSetup(ctx, d.conn, "mcpServerStatus/list", params, &response); err != nil {
			return "", err
		}
		for _, server := range response.Data {
			lines = append(lines, fmt.Sprintf("- %s · %s · %d tools", server.Name, server.AuthStatus, len(server.Tools)))
		}
		if response.NextCursor == "" || params["cursor"] == response.NextCursor {
			break
		}
		params["cursor"] = response.NextCursor
	}
	if len(lines) == 0 {
		return "No MCP servers were returned for this session.", nil
	}
	return strings.Join(lines, "\n"), nil
}
