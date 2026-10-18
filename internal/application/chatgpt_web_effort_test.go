package application

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/integrations/browser"
	"go.mewis.me/codemcp/internal/integrations/chatgptweb"
)

func TestChatGPTWebEffortInventoryAvailableAfterRuntimeRestart(t *testing.T) {
	root := t.TempDir()
	profile := applicationTestProfile(root)
	if err := os.MkdirAll(profile.LocalPath, 0700); err != nil {
		t.Fatal(err)
	}
	if err := chatgptweb.WriteAuthMarker(root, time.Now()); err != nil {
		t.Fatal(err)
	}
	newService := func() *ChatGPTWebService {
		return newApplicationChatGPTWebTestService(root, applicationChatGPTWebConfig(), profile)
	}
	first := newService()
	key, err := first.effortKey(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	levels := chatgptweb.EffortInventory{Mode: "slider", Levels: []int{2, 3, 4, 5}, CheckedAt: time.Now()}
	if err := first.effortStore.Save(key, levels); err != nil {
		t.Fatal(err)
	}
	second := newService()
	second.NewManager = nil
	got, err := second.EffortLevels(context.Background())
	if err != nil || !got.SameLevels(levels) {
		t.Fatalf("persistent effort inventory not usable without opening browser: got=%+v err=%v", got, err)
	}
}

func TestChatGPTWebEffortProbeUsesDedicatedDesktopLease(t *testing.T) {
	service := NewChatGPTWebService()
	service.Root = func() string { return t.TempDir() }
	runtime := newFakeDesktopChatGPTRuntime(chatgptweb.DesktopProfileStatus{
		Available: true, Ready: true, ProfileID: "profile_0123456789abcdef", Capacity: 3,
	})
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancel()
	_, err := service.probeEffortRuntime(ctx, runtime, "test-profile", service.effortEpoch.Load())
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("fake probe must time out without DOM capability evidence, got %v", err)
	}
	runtime.fakeChatGPTBrowserRuntime.mu.Lock()
	defer runtime.fakeChatGPTBrowserRuntime.mu.Unlock()
	if len(runtime.acquired) != 1 || len(runtime.released) != 1 || runtime.acquired[0] != runtime.released[0] || !strings.HasPrefix(runtime.acquired[0], "probe_") {
		t.Fatalf("desktop probe did not acquire and release owned temporary surface: acquire=%v release=%v", runtime.acquired, runtime.released)
	}
	if runtime.snapshot.ActiveLeases != 0 {
		t.Fatal("effort probe leaked a Desktop surface lease")
	}
	if runtime.primary == nil || len(runtime.primary.navigationSnapshot()) != 0 {
		t.Fatal("effort probe changed the user's primary surface")
	}
}

func TestChatGPTWebEffortProbeBrowserLeasesAreUniqueAndReleased(t *testing.T) {
	runtime := &fakeChatGPTBrowserRuntime{snapshot: browser.ManagerSnapshot{State: browser.ManagerRunning, Running: true, MaxTabs: 2}}
	first, releaseFirst, err := acquireEffortProbeTab(t.Context(), runtime)
	if err != nil {
		t.Fatal(err)
	}
	second, releaseSecond, err := acquireEffortProbeTab(t.Context(), runtime)
	if err != nil {
		t.Fatal(err)
	}
	if first == nil || second == nil {
		t.Fatal("browser effort probe did not acquire a tab")
	}
	runtime.mu.Lock()
	keys := append([]string(nil), runtime.acquired...)
	runtime.mu.Unlock()
	if len(keys) != 2 || keys[0] == keys[1] || !strings.HasPrefix(keys[0], "probe_") || !strings.HasPrefix(keys[1], "probe_") {
		t.Fatalf("browser effort probes did not use unique keys: %v", keys)
	}
	if err := releaseFirst(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := releaseSecond(t.Context()); err != nil {
		t.Fatal(err)
	}
	runtime.mu.Lock()
	defer runtime.mu.Unlock()
	if len(runtime.released) != 2 || runtime.snapshot.ActiveLeases != 0 {
		t.Fatalf("browser probe leases were not cleaned up: releases=%v active=%d", runtime.released, runtime.snapshot.ActiveLeases)
	}
}
