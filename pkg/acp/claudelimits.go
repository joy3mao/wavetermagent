// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 接收 Claude Code 的 get_usage 响应与 rate_limit_event。
// [OUTPUT]: 提供会话周期、每周和专项的订阅额度。
// [POS]: 额度归 Claude 驱动连接，由输入框下方的额度栏消费。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

package acp

import (
	"context"
	"encoding/json"
	"math"
	"time"
)

type claudeRateWindow struct {
	UsedPercent int    `json:"usedPercent"`
	Duration    int    `json:"windowDurationMins,omitempty"`
	ResetsAt    int64  `json:"resetsAt,omitempty"`
	Label       string `json:"label,omitempty"`
}

type claudeRateLimits struct {
	Primary    *claudeRateWindow  `json:"primary,omitempty"`
	Secondary  *claudeRateWindow  `json:"secondary,omitempty"`
	Additional []claudeRateWindow `json:"additional,omitempty"`
}

func claudeWindow(percent float64, duration int) *claudeRateWindow {
	return &claudeRateWindow{UsedPercent: int(math.Round(math.Min(100, math.Max(0, percent)))), Duration: duration}
}

func claudeUsageLimits(response map[string]any) (claudeRateLimits, bool) {
	var result claudeRateLimits
	limits, _ := response["rate_limits"].(map[string]any)
	rows, _ := limits["limits"].([]any)
	for _, value := range rows {
		row, _ := value.(map[string]any)
		percent, ok := row["percent"].(float64)
		if !ok {
			continue
		}
		window := claudeWindow(percent, 0)
		if reset, err := time.Parse(time.RFC3339, strField(row, "resets_at")); err == nil {
			window.ResetsAt = reset.Unix()
		}
		switch strField(row, "kind") {
		case "session":
			window.Duration = 300
			result.Primary = window
		case "weekly_all":
			window.Duration = 10080
			result.Secondary = window
		case "weekly_scoped":
			scope, _ := row["scope"].(map[string]any)
			model, _ := scope["model"].(map[string]any)
			surface, _ := scope["surface"].(map[string]any)
			window.Label = strField(model, "display_name")
			if window.Label == "" {
				window.Label = strField(surface, "display_name")
			}
			if window.Label != "" {
				result.Additional = append(result.Additional, *window)
			}
		}
	}
	return result, result.Primary != nil || result.Secondary != nil || len(result.Additional) > 0
}

func (d *claudeDriver) readClaudeRateLimits(ctx context.Context) (claudeRateLimits, error) {
	proc := d.getProc()
	if proc != nil && proc.alive() {
		response, _ := proc.control(ctx, map[string]any{"subtype": "get_usage", "skip_behaviors": true}, 12*time.Second)
		if limits, ok := claudeUsageLimits(response); ok {
			d.lock.Lock()
			defer d.lock.Unlock()
			if d.proc == proc {
				d.rateLimits = limits
			}
			return d.rateLimits, nil
		}
	}
	d.lock.Lock()
	defer d.lock.Unlock()
	return d.rateLimits, nil
}

func (d *claudeDriver) updateClaudeRateLimits(proc *claudeProc, msg map[string]any) {
	info, _ := msg["rate_limit_info"].(map[string]any)
	windows, _ := info["unifiedWindows"].(map[string]any)
	d.lock.Lock()
	if d.proc != proc {
		d.lock.Unlock()
		return
	}
	changed := false
	for _, bucket := range []struct {
		name     string
		duration int
		value    **claudeRateWindow
	}{
		{"five_hour", 300, &d.rateLimits.Primary},
		{"seven_day", 10080, &d.rateLimits.Secondary},
	} {
		data, _ := windows[bucket.name].(map[string]any)
		if data == nil && strField(info, "rateLimitType") == bucket.name {
			data = info
		}
		if utilization, ok := data["utilization"].(float64); ok {
			window := claudeWindow(utilization*100, bucket.duration)
			window.ResetsAt = int64(numField(data, "resetsAt"))
			*bucket.value = window
			changed = true
		}
	}
	snapshot := d.rateLimits
	d.lock.Unlock()
	if changed {
		params, err := json.Marshal(map[string]any{"update": map[string]any{
			"sessionUpdate": "rate_limits_update", "rateLimits": snapshot,
		}})
		if err == nil {
			d.host.HandleNotification(MethodSessionUpdate, params)
		}
	}
}
