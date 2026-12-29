// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 依赖 Claude Code CLI 的消息形状（tool_use、tool_result、内容块）与它写在 ~/.claude/projects 下的会话记录文件
// [OUTPUT]: 翻译 Claude 内容块。列表仅读会话首尾取摘要，完整回放逐行读日志。
// [POS]: acp 包中 Claude 原生驱动的纯翻译层。不启动进程、不持有状态；claudedriver 的实时流与历史回放共用这里的同一套翻译，保证两条路径渲染一致
// [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md

package acp

import (
	"bufio"
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

const (
	maxToolResultChars = 20000
	maxListedSessions  = 50
	maxTitleChars      = 80
	claudeSummaryBytes = 128 * 1024
)

var (
	claudeToolKinds = map[string]string{
		"Read": "read", "NotebookRead": "read",
		"Edit": "edit", "MultiEdit": "edit", "Write": "edit", "NotebookEdit": "edit",
		"Bash": "execute", "BashOutput": "execute", "KillShell": "execute", "KillBash": "execute",
		"Glob": "search", "Grep": "search", "LS": "search", "ToolSearch": "search",
		"WebFetch": "fetch", "WebSearch": "fetch",
		"Task": "think", "Agent": "think",
		"ExitPlanMode": "switch_mode", "EnterPlanMode": "switch_mode",
	}
	projectDirUnsafeRe = regexp.MustCompile(`[^a-zA-Z0-9]`)
)

func claudeToolKind(name string) string {
	if kind, ok := claudeToolKinds[name]; ok {
		return kind
	}
	return "other"
}

func strField(m map[string]any, key string) string {
	s, _ := m[key].(string)
	return s
}

func numField(m map[string]any, key string) float64 {
	n, _ := m[key].(float64)
	return n
}

func truncateRunes(s string, max int) string {
	runes := []rune(s)
	if len(runes) <= max {
		return s
	}
	return string(runes[:max]) + "…"
}

func claudeToolTitle(name string, input map[string]any) string {
	detail := ""
	switch name {
	case "Bash":
		detail = strField(input, "command")
	case "Read", "Edit", "MultiEdit", "Write":
		detail = filepath.Base(strField(input, "file_path"))
	case "NotebookEdit", "NotebookRead":
		detail = filepath.Base(strField(input, "notebook_path"))
	case "Glob", "Grep":
		detail = strField(input, "pattern")
	case "WebFetch":
		detail = strField(input, "url")
	case "WebSearch":
		detail = strField(input, "query")
	case "Task", "Agent":
		detail = strField(input, "description")
	}
	detail = strings.TrimSpace(strings.SplitN(detail, "\n", 2)[0])
	if detail == "" || detail == "." {
		return name
	}
	return name + " " + truncateRunes(detail, maxTitleChars)
}

func claudeToolPath(input map[string]any) string {
	for _, key := range []string{"file_path", "notebook_path", "path"} {
		if p := strField(input, key); filepath.IsAbs(p) {
			return p
		}
	}
	return ""
}

// claudeToolDiffs renders the edit tools' inputs as ACP diff content, so the panel shows the change itself.
func claudeToolDiffs(name string, input map[string]any) []any {
	path := strField(input, "file_path")
	if path == "" {
		return nil
	}
	switch name {
	case "Edit":
		return []any{map[string]any{"type": "diff", "path": path, "oldText": strField(input, "old_string"), "newText": strField(input, "new_string")}}
	case "Write":
		return []any{map[string]any{"type": "diff", "path": path, "newText": strField(input, "content")}}
	case "MultiEdit":
		edits, _ := input["edits"].([]any)
		var diffs []any
		for _, e := range edits {
			edit, ok := e.(map[string]any)
			if !ok {
				continue
			}
			diffs = append(diffs, map[string]any{"type": "diff", "path": path, "oldText": strField(edit, "old_string"), "newText": strField(edit, "new_string")})
		}
		return diffs
	}
	return nil
}

func claudeToolCall(id string, name string, input map[string]any, status string) map[string]any {
	update := map[string]any{
		"sessionUpdate": "tool_call",
		"toolCallId":    id,
		"name":          name,
		"title":         claudeToolTitle(name, input),
		"kind":          claudeToolKind(name),
		"status":        status,
	}
	if len(input) > 0 {
		update["rawInput"] = input
	}
	if path := claudeToolPath(input); path != "" {
		update["locations"] = []any{map[string]any{"path": path}}
	}
	if diffs := claudeToolDiffs(name, input); len(diffs) > 0 {
		update["content"] = diffs
	}
	return update
}

// claudeResultText flattens a tool_result content, which is either a string or a list of content blocks.
func claudeResultText(content any) string {
	switch v := content.(type) {
	case string:
		return v
	case []any:
		var parts []string
		for _, b := range v {
			block, ok := b.(map[string]any)
			if !ok {
				continue
			}
			if strField(block, "type") == "text" {
				parts = append(parts, strField(block, "text"))
			} else {
				parts = append(parts, "["+strField(block, "type")+"]")
			}
		}
		return strings.Join(parts, "\n")
	}
	return ""
}

// claudeToolResult turns a tool_result block into a tool_call_update.
// An ACP update replaces the whole content array, so edit tools keep their diff and only change status.
func claudeToolResult(id string, toolName string, content any, isError bool) map[string]any {
	update := map[string]any{"sessionUpdate": "tool_call_update", "toolCallId": id, "status": "completed"}
	if isError {
		update["status"] = "failed"
	}
	text := strings.TrimSpace(claudeResultText(content))
	if text == "" || (claudeToolKind(toolName) == "edit" && !isError) {
		return update
	}
	text = truncateRunes(text, maxToolResultChars)
	fence := "```"
	if strings.Contains(text, "```") {
		fence = "````"
	}
	update["content"] = []any{map[string]any{"type": "content", "content": map[string]any{"type": "text", "text": fence + "\n" + text + "\n" + fence}}}
	return update
}

// claudePlanFromTodos maps a TodoWrite input to an ACP plan update.
func claudePlanFromTodos(input map[string]any) map[string]any {
	todos, _ := input["todos"].([]any)
	entries := make([]any, 0, len(todos))
	for _, t := range todos {
		todo, ok := t.(map[string]any)
		if !ok {
			continue
		}
		status := strField(todo, "status")
		if status != "in_progress" && status != "completed" {
			status = "pending"
		}
		entries = append(entries, map[string]any{"content": strField(todo, "content"), "priority": "medium", "status": status})
	}
	return map[string]any{"sessionUpdate": "plan", "entries": entries}
}

func claudeChunk(kind string, block map[string]any, messageId string) map[string]any {
	update := map[string]any{"sessionUpdate": kind, "content": block}
	if messageId != "" {
		update["messageId"] = messageId
	}
	return update
}

func uriToPath(uri string) string {
	return strings.TrimPrefix(uri, "file://")
}

// claudePromptContent converts ACP prompt blocks to the content blocks of a Claude user message.
func claudePromptContent(blocks []any) []any {
	var out []any
	for _, b := range blocks {
		block, ok := b.(map[string]any)
		if !ok {
			continue
		}
		switch strField(block, "type") {
		case "text":
			out = append(out, map[string]any{"type": "text", "text": strField(block, "text")})
		case "image":
			out = append(out, map[string]any{"type": "image", "source": map[string]any{"type": "base64", "media_type": strField(block, "mimeType"), "data": strField(block, "data")}})
		case "resource_link":
			// an @-mention makes Claude Code attach the file itself
			out = append(out, map[string]any{"type": "text", "text": "@" + uriToPath(strField(block, "uri"))})
		case "resource":
			res, _ := block["resource"].(map[string]any)
			if text := strField(res, "text"); text != "" {
				out = append(out, map[string]any{"type": "text", "text": fmt.Sprintf("Contents of %s:\n```\n%s\n```", uriToPath(strField(res, "uri")), text)})
			}
		}
	}
	return out
}

// ---------------------------------------------------------------- transcripts on disk

func claudeConfigDir() string {
	if dir := os.Getenv("CLAUDE_CONFIG_DIR"); dir != "" {
		return dir
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".claude")
}

// Claude Code stores a project's transcripts under its cwd with every non-alphanumeric character replaced by "-".
func claudeProjectDir(cwd string) string {
	return filepath.Join(claudeConfigDir(), "projects", projectDirUnsafeRe.ReplaceAllString(cwd, "-"))
}

func claudeTranscriptPath(sessionId string, cwd string) string {
	direct := filepath.Join(claudeProjectDir(cwd), sessionId+".jsonl")
	if _, err := os.Stat(direct); err == nil {
		return direct
	}
	matches, _ := filepath.Glob(filepath.Join(claudeConfigDir(), "projects", "*", sessionId+".jsonl"))
	if len(matches) > 0 {
		return matches[0]
	}
	return ""
}

func forEachTranscriptLine(path string, fn func(line []byte)) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	reader := bufio.NewReaderSize(file, 1024*1024)
	for {
		line, err := reader.ReadBytes('\n')
		if len(bytes.TrimSpace(line)) > 0 {
			fn(line)
		}
		if err != nil {
			return nil
		}
	}
}

type transcriptEntry struct {
	Type        string `json:"type"`
	Uuid        string `json:"uuid"`
	Cwd         string `json:"cwd"`
	IsSidechain bool   `json:"isSidechain"`
	IsMeta      bool   `json:"isMeta"`
	AiTitle     string `json:"aiTitle"`
	Message     struct {
		Content any `json:"content"`
	} `json:"message"`
}

func (e *transcriptEntry) isConversation() bool {
	return (e.Type == "user" || e.Type == "assistant") && !e.IsSidechain && !e.IsMeta
}

// userTextIsVisible filters the synthetic user entries Claude Code writes for commands and reminders.
func userTextIsVisible(text string) bool {
	trimmed := strings.TrimSpace(text)
	return trimmed != "" && !strings.HasPrefix(trimmed, "<")
}

type claudeSessionSummary struct {
	title string
	cwd   string
}

// summarizeClaudeSession reads a transcript's title (the generated one, else the first user prompt) and its directory.
func summarizeClaudeSession(path string, size int64) claudeSessionSummary {
	file, err := os.Open(path)
	if err != nil {
		return claudeSessionSummary{}
	}
	defer file.Close()

	var summary claudeSessionSummary
	firstPrompt := ""
	consumeLine := func(line []byte) {
		isTitle := bytes.Contains(line, []byte(`"ai-title"`))
		needsUser := (firstPrompt == "" || summary.cwd == "") && bytes.Contains(line, []byte(`"type":"user"`))
		if !isTitle && !needsUser {
			return
		}
		var entry transcriptEntry
		if json.Unmarshal(line, &entry) != nil {
			return
		}
		if entry.Type == "ai-title" && entry.AiTitle != "" {
			summary.title = entry.AiTitle
			return
		}
		if entry.Type != "user" {
			return
		}
		if summary.cwd == "" {
			summary.cwd = entry.Cwd
		}
		if firstPrompt != "" || !entry.isConversation() {
			return
		}
		text, _ := entry.Message.Content.(string)
		if text == "" {
			text = claudeResultText(entry.Message.Content)
		}
		if userTextIsVisible(text) {
			firstPrompt = truncateRunes(strings.SplitN(strings.TrimSpace(text), "\n", 2)[0], maxTitleChars)
		}
	}
	if size <= 2*claudeSummaryBytes {
		data, _ := io.ReadAll(io.LimitReader(file, 2*claudeSummaryBytes))
		for _, line := range bytes.Split(data, []byte{'\n'}) {
			consumeLine(line)
		}
	} else {
		head, _ := io.ReadAll(io.LimitReader(file, claudeSummaryBytes))
		if end := bytes.LastIndexByte(head, '\n'); end >= 0 {
			for _, line := range bytes.Split(head[:end], []byte{'\n'}) {
				consumeLine(line)
			}
		}
		// 头部取首个用户提示和目录。末尾的最新标题覆盖头部标题。
		tail, _ := io.ReadAll(io.NewSectionReader(file, size-claudeSummaryBytes, claudeSummaryBytes))
		if start := bytes.IndexByte(tail, '\n'); start >= 0 {
			for _, line := range bytes.Split(tail[start+1:], []byte{'\n'}) {
				consumeLine(line)
			}
		}
	}
	if summary.title == "" {
		summary.title = firstPrompt
	}
	return summary
}

// claudeListSessions lists stored sessions, newest first. An empty cwd lists every project.
func claudeListSessions(cwd string) []any {
	type sessionFile struct {
		path    string
		modTime time.Time
		size    int64
	}
	var files []sessionFile
	addProject := func(dir string) {
		entries, _ := os.ReadDir(dir)
		for _, entry := range entries {
			if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".jsonl") {
				continue
			}
			path := filepath.Join(dir, entry.Name())
			info, err := entry.Info()
			if entry.Type()&os.ModeSymlink != 0 {
				info, err = os.Stat(path)
			}
			if err != nil || !info.Mode().IsRegular() || info.Size() == 0 {
				continue
			}
			files = append(files, sessionFile{path, info.ModTime(), info.Size()})
		}
	}
	if cwd != "" {
		addProject(claudeProjectDir(cwd))
	} else {
		root := filepath.Join(claudeConfigDir(), "projects")
		projects, _ := os.ReadDir(root)
		for _, project := range projects {
			if project.IsDir() || project.Type()&os.ModeSymlink != 0 {
				addProject(filepath.Join(root, project.Name()))
			}
		}
	}
	sort.Slice(files, func(i, j int) bool { return files[i].modTime.After(files[j].modTime) })
	if len(files) > maxListedSessions {
		files = files[:maxListedSessions]
	}
	sessions := make([]any, 0, len(files))
	for _, f := range files {
		summary := summarizeClaudeSession(f.path, f.size)
		if summary.title == "" {
			continue
		}
		sessionCwd := summary.cwd
		if sessionCwd == "" {
			sessionCwd = cwd
		}
		sessions = append(sessions, map[string]any{
			"sessionId": strings.TrimSuffix(filepath.Base(f.path), ".jsonl"),
			"cwd":       sessionCwd,
			"title":     summary.title,
			"updatedAt": f.modTime.UTC().Format(time.RFC3339),
		})
	}
	return sessions
}

var claudeSessionIdRe = regexp.MustCompile(`^[a-zA-Z0-9-]+$`)

// claudeDeleteSession removes a stored session: its transcript and the directory of
// subagent transcripts and tool results Claude Code keeps beside it. The id is checked
// first because it becomes part of a path.
func claudeDeleteSession(sessionId string, cwd string) error {
	if !claudeSessionIdRe.MatchString(sessionId) {
		return fmt.Errorf("invalid session id: %q", sessionId)
	}
	path := claudeTranscriptPath(sessionId, cwd)
	if path == "" {
		return fmt.Errorf("session not found: %s", sessionId)
	}
	if err := os.Remove(path); err != nil {
		return err
	}
	return os.RemoveAll(strings.TrimSuffix(path, ".jsonl"))
}

// claudeMessageUpdates translates the content of one user or assistant message.
// streamedText is true when the text and thinking of this message already went out as live deltas.
func claudeMessageUpdates(role string, content any, messageId string, toolNames map[string]string, toolStatus string, streamedText bool) []map[string]any {
	if text, ok := content.(string); ok {
		if role != "user" || !userTextIsVisible(text) {
			return nil
		}
		return []map[string]any{claudeChunk("user_message_chunk", map[string]any{"type": "text", "text": text}, messageId)}
	}
	blocks, _ := content.([]any)
	var updates []map[string]any
	for _, b := range blocks {
		block, ok := b.(map[string]any)
		if !ok {
			continue
		}
		switch strField(block, "type") {
		case "text":
			text := strField(block, "text")
			if role == "user" && userTextIsVisible(text) {
				updates = append(updates, claudeChunk("user_message_chunk", map[string]any{"type": "text", "text": text}, messageId))
			}
			if role == "assistant" && !streamedText && text != "" {
				updates = append(updates, claudeChunk("agent_message_chunk", map[string]any{"type": "text", "text": text}, messageId))
			}
		case "thinking":
			if text := strField(block, "thinking"); role == "assistant" && !streamedText && text != "" {
				updates = append(updates, claudeChunk("agent_thought_chunk", map[string]any{"type": "text", "text": text}, messageId))
			}
		case "image":
			source, _ := block["source"].(map[string]any)
			if role == "user" && strField(source, "type") == "base64" {
				image := map[string]any{"type": "image", "mimeType": strField(source, "media_type"), "data": strField(source, "data")}
				updates = append(updates, claudeChunk("user_message_chunk", image, messageId))
			}
		case "tool_use":
			id, name := strField(block, "id"), strField(block, "name")
			input, _ := block["input"].(map[string]any)
			toolNames[id] = name
			if name == "TodoWrite" {
				updates = append(updates, claudePlanFromTodos(input))
				continue
			}
			updates = append(updates, claudeToolCall(id, name, input, toolStatus))
		case "tool_result":
			id := strField(block, "tool_use_id")
			if toolNames[id] == "TodoWrite" {
				continue
			}
			isError, _ := block["is_error"].(bool)
			updates = append(updates, claudeToolResult(id, toolNames[id], block["content"], isError))
		}
	}
	return updates
}

// claudeReplayTranscript emits a stored session as session/update payloads, in order.
func claudeReplayTranscript(path string, emit func(update map[string]any)) error {
	toolNames := make(map[string]string)
	return forEachTranscriptLine(path, func(line []byte) {
		var entry transcriptEntry
		if json.Unmarshal(line, &entry) != nil || !entry.isConversation() {
			return
		}
		for _, update := range claudeMessageUpdates(entry.Type, entry.Message.Content, entry.Uuid, toolNames, "completed", false) {
			emit(update)
		}
	})
}
