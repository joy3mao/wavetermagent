// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 接收 Codex 账户额度查询结果和增量通知。
// [OUTPUT]: 为面板提供主额度周期和余额。
// [POS]: 额度快照由连接持有。查询和通知独立于会话。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

package acp

import (
	"context"
	"encoding/json"
	"time"
)

type codexRateWindow struct {
	UsedPercent        int   `json:"usedPercent"`
	WindowDurationMins int   `json:"windowDurationMins,omitempty"`
	ResetsAt           int64 `json:"resetsAt,omitempty"`
}

type codexCredits struct {
	Balance    *string `json:"balance"`
	HasCredits bool    `json:"hasCredits"`
	Unlimited  bool    `json:"unlimited"`
}

type codexRateLimits struct {
	LimitID   string           `json:"limitId,omitempty"`
	Primary   *codexRateWindow `json:"primary,omitempty"`
	Secondary *codexRateWindow `json:"secondary,omitempty"`
	Credits   *codexCredits    `json:"credits,omitempty"`
}

type codexRateLimitsResponse struct {
	RateLimits     *codexRateLimits            `json:"rateLimits"`
	RateLimitsByID map[string]*codexRateLimits `json:"rateLimitsByLimitId"`
}

func (d *codexDriver) readRateLimits(ctx context.Context, cwd string) (*codexRateLimits, error) {
	if err := d.ensureProc(ctx, cwd); err != nil {
		return nil, err
	}
	d.lock.Lock()
	conn, version := d.conn, d.rateLimitVersion
	d.lock.Unlock()

	ctx, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	var response codexRateLimitsResponse
	err := conn.Call(ctx, "account/rateLimits/read", map[string]bool{"excludeResetCreditDetails": true}, &response)

	d.lock.Lock()
	defer d.lock.Unlock()
	if err != nil {
		if d.rateLimits != nil {
			return d.rateLimits, nil
		}
		return nil, err
	}
	snapshot := response.RateLimitsByID["codex"]
	if snapshot == nil {
		snapshot = response.RateLimits
	}
	if snapshot == nil || (snapshot.LimitID != "" && snapshot.LimitID != "codex") {
		snapshot = &codexRateLimits{}
	}
	if d.rateLimitVersion != version && d.rateLimits != nil {
		latest := *d.rateLimits
		latest.fillMissing(snapshot)
		snapshot = &latest
	}
	d.rateLimits = snapshot
	d.rateLimitVersion++
	return snapshot, nil
}

func (d *codexDriver) updateRateLimits(params json.RawMessage) {
	var update codexRateLimitsResponse
	if json.Unmarshal(params, &update) != nil || update.RateLimits == nil {
		return
	}
	snapshot := update.RateLimits
	if snapshot.LimitID != "" && snapshot.LimitID != "codex" {
		return
	}
	d.lock.Lock()
	defer d.lock.Unlock()
	if previous := d.rateLimits; previous != nil {
		snapshot.fillMissing(previous)
	}
	d.rateLimitVersion++
	d.rateLimits = snapshot
	d.emit("", map[string]any{"sessionUpdate": "rate_limits_update", "rateLimits": snapshot})
}

func (limits *codexRateLimits) fillMissing(fallback *codexRateLimits) {
	if limits.Primary == nil {
		limits.Primary = fallback.Primary
	}
	if limits.Secondary == nil {
		limits.Secondary = fallback.Secondary
	}
	if limits.Credits == nil {
		limits.Credits = fallback.Credits
	}
}
