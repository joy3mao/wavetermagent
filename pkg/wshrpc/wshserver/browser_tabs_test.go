// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 使用浏览器区块已有的标签 URL。
// [OUTPUT]: 验证 URL 匹配与区块旧数据兼容。
// [POS]: 覆盖重复链接打开时的标签选择。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

package wshserver

import (
	"testing"

	"github.com/wavetermdev/waveterm/pkg/waveobj"
)

func TestFindBrowserTab(t *testing.T) {
	meta := waveobj.MetaMapType{
		"url":       "https://example.org",
		"web:tab:a": "https://example.org/path?a=1#one",
		"web:tab:b": "https://example.org/path?a=1#two",
		"web:tab:c": "about:blank",
	}
	for _, tc := range []struct{ address, want string }{
		{"https://EXAMPLE.org/", "url"},
		{"https://example.org/path?a=1#two", "web:tab:b"},
		{"https://example.org/path?a=2#two", ""},
		{"https://example.org/path?a=1#three", ""},
		{"about:blank", ""},
	} {
		if got := findBrowserTab(meta, tc.address); got != tc.want {
			t.Errorf("findBrowserTab(%q) = %q, want %q", tc.address, got, tc.want)
		}
	}
	meta["web:hide-first"] = true
	if got := findBrowserTab(meta, "https://example.org/"); got != "" {
		t.Errorf("closed first tab should not match, got %q", got)
	}
}
