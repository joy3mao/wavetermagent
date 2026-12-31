// Copyright 2026, Command Line Inc.
// SPDX-License-Identifier: Apache-2.0

// [INPUT]: 使用临时配置目录和真实 SQLite 数据库。
// [OUTPUT]: 验证工作区列表和标签页浏览器默认值。
// [POS]: 覆盖首个标签页创建、后续新增和读取已有配置。
// [PROTOCOL]: Update this header on change, then check AGENTS.md

package wcore

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/google/uuid"
	"github.com/wavetermdev/waveterm/pkg/wavebase"
	"github.com/wavetermdev/waveterm/pkg/waveobj"
	"github.com/wavetermdev/waveterm/pkg/wconfig"
	"github.com/wavetermdev/waveterm/pkg/wstore"
)

func TestBrowserDefaultsAreCopiedOnlyWhenCreatingFirstTab(t *testing.T) {
	ctx := initTestWStore(t)
	previousConfigHome := wavebase.ConfigHome_VarCache
	wavebase.ConfigHome_VarCache = t.TempDir()
	t.Cleanup(func() { wavebase.ConfigHome_VarCache = previousConfigHome })

	settings := waveobj.MetaMapType{
		"web:cdpenabled":  true,
		"web:cdpport":     json.Number("9224"),
		"web:proxymode":   "fixed",
		"web:proxyserver": "http://127.0.0.1:7890",
		"web:proxybypass": "*.example.test",
		"web:proxypacurl": "/tmp/proxy.pac",
		"web:defaulturl":  "https://example.test",
	}
	if err := wconfig.SetBaseConfigValue(settings); err != nil {
		t.Fatal(err)
	}
	ws := &waveobj.Workspace{OID: uuid.NewString()}
	if err := wstore.DBInsert(ctx, ws); err != nil {
		t.Fatal(err)
	}
	first, err := createTabObj(ctx, ws.OID, "T1")
	if err != nil {
		t.Fatal(err)
	}
	if len(first.Meta) != 6 || first.Meta["web:cdpport"] != int64(9224) {
		t.Fatalf("first tab did not copy the six browser settings: %v", first.Meta)
	}
	for _, key := range []string{"web:cdpenabled", "web:proxymode", "web:proxyserver", "web:proxybypass", "web:proxypacurl"} {
		if first.Meta[key] != settings[key] {
			t.Errorf("first tab setting %s = %v, want %v", key, first.Meta[key], settings[key])
		}
	}
	if err := wconfig.SetBaseConfigValue(waveobj.MetaMapType{"web:cdpenabled": false, "web:proxymode": "direct", "web:cdpport": nil}); err != nil {
		t.Fatal(err)
	}
	additional, err := createTabObj(ctx, ws.OID, "T2")
	if err != nil || len(additional.Meta) != 0 {
		t.Fatalf("additional tab should start with built-in defaults: %v, %v", additional, err)
	}
	restored, err := wstore.DBMustGet[*waveobj.Tab](ctx, first.OID)
	if err != nil || restored.Meta["web:cdpenabled"] != true || restored.Meta["web:proxymode"] != "fixed" {
		t.Fatalf("saved tab should retain its own browser settings: %v, %v", restored, err)
	}
	for _, tab := range []*waveobj.Tab{first, additional} {
		if _, err := DeleteTab(ctx, ws.OID, tab.OID, false); err != nil {
			t.Fatal(err)
		}
	}
	reopened, err := createTabObj(ctx, ws.OID, "T1")
	if err != nil || reopened.Meta["web:cdpenabled"] != false || reopened.Meta["web:proxymode"] != "direct" || reopened.Meta["web:cdpport"] != nil {
		t.Fatalf("new first tab should copy current settings: %v, %v", reopened, err)
	}
}

// initTestWStore points wstore at a fresh, real sqlite DB (real migrations,
// real driver - not mocked) under t.TempDir() so each test gets an isolated
// store. Creates the db subdirectory directly rather than via
// wavebase.EnsureWaveDBDir(), which caches success process-wide by a fixed
// key - fine for a real single-lifetime process, but it would silently
// no-op for every test after the first, each pointed at its own fresh
// (not-yet-existing) temp dir.
func initTestWStore(t *testing.T) context.Context {
	t.Helper()
	dataDir := t.TempDir()
	wavebase.DataHome_VarCache = dataDir
	if err := os.MkdirAll(filepath.Join(dataDir, wavebase.WaveDBDir), 0700); err != nil {
		t.Fatalf("failed to create wave db dir: %v", err)
	}
	if err := wstore.InitWStore(); err != nil {
		t.Fatalf("failed to init wstore: %v", err)
	}
	return context.Background()
}

func containsWorkspaceId(list waveobj.WorkspaceList, id string) bool {
	for _, entry := range list {
		if entry.WorkspaceId == id {
			return true
		}
	}
	return false
}

// TestListWorkspaces_ExcludesUnsavedWithoutMutating confirms ListWorkspaces
// keeps excluding an unsaved (blank Name/Icon/Color) workspace - this is the
// intentional CreateWindow/DeleteWorkspace scratch-workspace lifecycle
// (blank workspaces are deliberately unnamed until a user "saves" them, and
// auto-cleaned up on window close otherwise), not the bug. It must also
// leave the unsaved workspace's stored fields completely untouched - no
// backfill, no persistence - since writing defaults into it would silently
// convert it into a "saved" workspace and break that cleanup lifecycle.
func TestListWorkspaces_ExcludesUnsavedWithoutMutating(t *testing.T) {
	ctx := initTestWStore(t)

	saved := &waveobj.Workspace{
		OID:    uuid.NewString(),
		Name:   "Workspace1",
		Icon:   "flask",
		Color:  "#FF453A",
		TabIds: []string{uuid.NewString()},
	}
	if err := wstore.DBInsert(ctx, saved); err != nil {
		t.Fatalf("failed to insert saved workspace: %v", err)
	}

	unsavedTabId := uuid.NewString()
	unsaved := &waveobj.Workspace{
		OID:    uuid.NewString(),
		Name:   "",
		Icon:   "",
		Color:  "",
		TabIds: []string{unsavedTabId},
	}
	if err := wstore.DBInsert(ctx, unsaved); err != nil {
		t.Fatalf("failed to insert unsaved workspace: %v", err)
	}

	list, err := ListWorkspaces(ctx)
	if err != nil {
		t.Fatalf("ListWorkspaces failed: %v", err)
	}
	if len(list) != 1 || !containsWorkspaceId(list, saved.OID) {
		t.Fatalf("expected only the saved workspace, got %+v", list)
	}
	if containsWorkspaceId(list, unsaved.OID) {
		t.Fatalf("unsaved workspace must stay excluded from ListWorkspaces (switcher-facing)")
	}

	// The unsaved workspace's stored fields must be byte-for-byte untouched
	// by the call - no backfill, no persisted mutation of any kind.
	refetched, err := wstore.DBMustGet[*waveobj.Workspace](ctx, unsaved.OID)
	if err != nil {
		t.Fatalf("failed to refetch unsaved workspace: %v", err)
	}
	if refetched.Name != "" || refetched.Icon != "" || refetched.Color != "" {
		t.Fatalf("ListWorkspaces must not persist any backfill into an unsaved workspace, got name=%q icon=%q color=%q",
			refetched.Name, refetched.Icon, refetched.Color)
	}
	if len(refetched.TabIds) != 1 || refetched.TabIds[0] != unsavedTabId {
		t.Fatalf("ListWorkspaces must not disturb existing fields, got TabIds=%v", refetched.TabIds)
	}
}

// TestListAllWorkspaces_IncludesUnsavedWithoutMutating is the actual fix:
// CLI tooling (wsh workspace list, wsh blocks list) needs visibility into
// every live workspace regardless of saved status - confirmed against a
// real user's database, where an unsaved workspace held a continuously-used
// session's own tab, completely invisible to those commands. It must
// include the unsaved workspace, but - just like ListWorkspaces - must
// never write anything into it; only the caller decides whether/how to
// display an unnamed workspace.
func TestListAllWorkspaces_IncludesUnsavedWithoutMutating(t *testing.T) {
	ctx := initTestWStore(t)

	saved := &waveobj.Workspace{
		OID:    uuid.NewString(),
		Name:   "Workspace1",
		Icon:   "flask",
		Color:  "#FF453A",
		TabIds: []string{uuid.NewString()},
	}
	if err := wstore.DBInsert(ctx, saved); err != nil {
		t.Fatalf("failed to insert saved workspace: %v", err)
	}

	unsavedTabId := uuid.NewString()
	unsaved := &waveobj.Workspace{
		OID:    uuid.NewString(),
		Name:   "",
		Icon:   "",
		Color:  "",
		TabIds: []string{unsavedTabId},
	}
	if err := wstore.DBInsert(ctx, unsaved); err != nil {
		t.Fatalf("failed to insert unsaved workspace: %v", err)
	}

	list, err := ListAllWorkspaces(ctx)
	if err != nil {
		t.Fatalf("ListAllWorkspaces failed: %v", err)
	}
	if len(list) != 2 {
		t.Fatalf("expected both workspaces (the unsaved one must now be visible to CLI tooling), got %d: %+v", len(list), list)
	}
	if !containsWorkspaceId(list, saved.OID) || !containsWorkspaceId(list, unsaved.OID) {
		t.Fatalf("expected both workspace IDs present, got %+v", list)
	}

	// No mutation, same as ListWorkspaces - this function only changes what
	// gets included, never what gets written.
	refetched, err := wstore.DBMustGet[*waveobj.Workspace](ctx, unsaved.OID)
	if err != nil {
		t.Fatalf("failed to refetch unsaved workspace: %v", err)
	}
	if refetched.Name != "" || refetched.Icon != "" || refetched.Color != "" {
		t.Fatalf("ListAllWorkspaces must not persist any backfill either, got name=%q icon=%q color=%q",
			refetched.Name, refetched.Icon, refetched.Color)
	}
	if len(refetched.TabIds) != 1 || refetched.TabIds[0] != unsavedTabId {
		t.Fatalf("ListAllWorkspaces must not disturb existing fields, got TabIds=%v", refetched.TabIds)
	}
}
