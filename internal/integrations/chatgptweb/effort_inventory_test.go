package chatgptweb

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestEffortInventoryStorePersistsAndIsProfileScoped(t *testing.T) {
	root := t.TempDir()
	store := NewEffortInventoryStore(func() string { return root })
	levels := EffortInventory{Mode: "slider", Levels: []int{2, 3, 4, 5, 6}, CheckedAt: time.Now().UTC()}
	if err := store.Save("profile-A", levels); err != nil {
		t.Fatal(err)
	}
	if _, ok := store.Load("profile-B"); ok {
		t.Fatal("effort cache leaked across browser profiles")
	}
	restarted := NewEffortInventoryStore(func() string { return root })
	got, ok := restarted.Load("profile-A")
	if !ok || !got.SameLevels(levels) {
		t.Fatalf("persisted cache lost across restart: %+v valid=%v", got, ok)
	}
	info, err := os.Stat(filepath.Join(root, "browser", "chatgpt-effort-levels.json"))
	if err != nil || info.Mode().Perm()&0077 != 0 {
		t.Fatalf("persistent effort file permissions: %v %v", info, err)
	}
	if err := restarted.Clear(); err != nil {
		t.Fatal(err)
	}
	if _, ok := NewEffortInventoryStore(func() string { return root }).Load("profile-A"); ok {
		t.Fatal("removed effort cache reappeared")
	}
}

func TestEffortInventoryRejectsCorruptOrUnsupportedLevels(t *testing.T) {
	for _, inv := range []EffortInventory{
		{Mode: "slider", Levels: []int{1, 2}, CheckedAt: time.Now()},
		{Mode: "slider", Levels: []int{2, 4}, CheckedAt: time.Now()},
		{Mode: "slider", CheckedAt: time.Now()},
		{Mode: "think", Levels: []int{2}, CheckedAt: time.Now()},
		{Mode: "think"},
	} {
		if inv.Valid() {
			t.Fatalf("invalid cached inventory accepted: %+v", inv)
		}
	}
	root := t.TempDir()
	store := NewEffortInventoryStore(func() string { return root })
	if err := os.MkdirAll(filepath.Join(root, "browser"), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, "browser", "chatgpt-effort-levels.json"), []byte(`{"version":1,"key":"profile","effort":{"mode":"slider","levels":[1,2],"checked_at":"2026-10-18T00:00:00Z"}}`), 0600); err != nil {
		t.Fatal(err)
	}
	if _, ok := store.Load("profile"); ok {
		t.Fatal("corrupt cached inventory accepted")
	}
}

func TestManagedEffortCacheMismatchStopsBeforeAttachAndRefreshes(t *testing.T) {
	tab := paidReadyTab()
	tab.paidSlider.Maximum = "3"
	tab.attachText = "Audit service"
	old := EffortInventory{Mode: "slider", Levels: []int{2, 3, 4, 5, 6}, CheckedAt: time.Now()}
	var refreshed EffortInventory
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{
		Prompt: tab.attachText, RequireNonInstant: true, EffortLevel: 4,
		ExpectedEffort: old, ObserveEffort: func(inv EffortInventory) error { refreshed = inv; return nil },
	})
	if !IsDriverErrorCode(err, ErrorEffortMismatch) || tab.attachCalls != 0 || tab.sendCalls != 0 {
		t.Fatalf("cached mismatch must not submit: err=%v attach=%d send=%d", err, tab.attachCalls, tab.sendCalls)
	}
	if !refreshed.Valid() || refreshed.SameLevels(old) || refreshed.Mode != "slider" {
		t.Fatalf("live effort levels were not refreshed: %+v", refreshed)
	}
}

func TestEffortProbeUsesIsolatedTabWithoutSubmitting(t *testing.T) {
	for _, tc := range []struct {
		name  string
		tab   *driverFakeTab
		mode  string
		count int
	}{
		{"paid", paidReadyTab(), "slider", 5},
		{"free", freeReadyTab(), "think", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(context.Background(), time.Second)
			defer cancel()
			inventory, err := ProbeEffortInventory(ctx, tc.tab)
			if err != nil || inventory.Mode != tc.mode || len(inventory.Levels) != tc.count || tc.tab.attachCalls != 0 || tc.tab.sendCalls != 0 {
				t.Fatalf("probe must not submit: inventory=%+v err=%v attach=%d send=%d", inventory, err, tc.tab.attachCalls, tc.tab.sendCalls)
			}
		})
	}
}
