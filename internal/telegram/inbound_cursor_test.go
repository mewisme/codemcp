package telegram

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/config"
)

func TestTelegramInboundCursorRestartAndBotTokenIsolation(t *testing.T) {
	root := t.TempDir()
	first := newInboundCursorStore(root, "secret-token-a", 1000)
	if offset, err := first.Load(); err != nil || offset != 0 {
		t.Fatalf("new cursor offset=%d err=%v", offset, err)
	}
	if offset, err := first.Commit(11); err != nil || offset != 11 {
		t.Fatalf("cursor commit=%d err=%v", offset, err)
	}
	if offset, err := first.Commit(9); err != nil || offset != 11 {
		t.Fatalf("duplicate cursor moved backwards: %d %v", offset, err)
	}
	if offset, err := newInboundCursorStore(root, "secret-token-a", 1000).Load(); err != nil || offset != 11 {
		t.Fatalf("restart cursor offset=%d err=%v", offset, err)
	}
	for _, foreign := range []*inboundCursorStore{
		newInboundCursorStore(root, "secret-token-b", 1000),
		newInboundCursorStore(root, "secret-token-a", 2000),
	} {
		if offset, err := foreign.Load(); err != nil || offset != 0 {
			t.Fatalf("foreign identity inherited cursor=%d err=%v", offset, err)
		}
		if _, err := foreign.Commit(3); err != nil {
			t.Fatal(err)
		}
	}
	if offset, err := first.Load(); err != nil || offset != 11 {
		t.Fatalf("new bot overwritten original cursor: %d %v", offset, err)
	}
	contents, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(inboundCursorFile)))
	if err != nil {
		t.Fatal(err)
	}
	if stringContains := string(contents); len(stringContains) == 0 ||
		bytesContain(contents, []byte("secret-token-a")) {
		t.Fatal("inbound cursor disclosed the raw Telegram token")
	}
}

func bytesContain(haystack, needle []byte) bool {
	return len(needle) > 0 && len(haystack) >= len(needle) &&
		strings.Contains(string(haystack), string(needle))
}

func TestTelegramInboundCursorFailsClosedOnCorruptOrSymlinkStore(t *testing.T) {
	root := t.TempDir()
	store := newInboundCursorStore(root, "token", 1000)
	if err := os.MkdirAll(filepath.Dir(store.path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(store.path, []byte("{corrupt"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Load(); err == nil {
		t.Fatal("malformed cursor was silently interpreted as offset zero")
	}
	if _, err := store.Commit(3); err == nil {
		t.Fatal("malformed cursor was overwritten by a false successful ACK")
	}
	if err := os.Remove(store.path); err != nil {
		t.Fatal(err)
	}
	elsewhere := filepath.Join(t.TempDir(), "target")
	if err := os.WriteFile(elsewhere, []byte("sensitive"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(elsewhere, store.path); err != nil {
		t.Skipf("symlinks unavailable: %v", err)
	}
	if _, err := store.Load(); err == nil {
		t.Fatal("symlink cursor store was accepted")
	}
	if _, err := store.Commit(3); err == nil {
		t.Fatal("symlink cursor store was overwritten")
	}
}

func TestTelegramInboundCursorConcurrentCommitsCannotRegress(t *testing.T) {
	root := t.TempDir()
	var wg sync.WaitGroup
	for id := int64(1); id <= 20; id++ {
		wg.Add(1)
		go func(next int64) {
			defer wg.Done()
			if _, err := newInboundCursorStore(root, "token", 1000).Commit(next); err != nil {
				t.Error(err)
			}
		}(id)
	}
	wg.Wait()
	got, err := newInboundCursorStore(root, "token", 1000).Load()
	if err != nil || got != 20 {
		t.Fatalf("parallel durable cursor regressed: %d %v", got, err)
	}
}

func TestTelegramPollingAcknowledgesOnlyHandledUpdatesAndPersistsAcrossRestart(t *testing.T) {
	root := t.TempDir()
	if err := SetToken(root, "123456:test-token"); err != nil {
		t.Fatal(err)
	}
	update := Update{UpdateID: 10, Message: &Message{
		From: &User{ID: 42}, Chat: Chat{ID: 42, Type: "private"}, Text: "/status",
	}}
	api := &fakeAPI{results: []fakePollResult{{updates: []Update{update}}, {updates: []Update{update}}}}
	runtime := NewRuntime(Options{Root: root, Factory: func(string) API { return api },
		PollTimeout: time.Millisecond, ReconnectDelay: func(int) time.Duration { return time.Millisecond }})
	var attempts int
	var mu sync.Mutex
	runtime.SetResultHandler(func(context.Context, Update) error {
		mu.Lock()
		defer mu.Unlock()
		attempts++
		if attempts == 1 {
			return errors.New("retryable handler error")
		}
		return nil
	})
	if err := runtime.Reconcile(t.Context(), config.TelegramConfig{Enabled: true, AllowedUserIDs: []int64{42}}); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(3 * time.Second)
	for runtime.Health().NextOffset != 11 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	runtime.Stop()
	if runtime.Health().NextOffset != 11 {
		t.Fatalf("successful retry was not durably committed: %#v", runtime.Health())
	}
	mu.Lock()
	gotAttempts := attempts
	mu.Unlock()
	if gotAttempts != 2 {
		t.Fatalf("handler attempts=%d want 2", gotAttempts)
	}
	offsets, _, _ := api.snapshot()
	if len(offsets) < 2 || offsets[0] != 0 || offsets[1] != 0 {
		t.Fatalf("a failed handler was remotely acknowledged: %v", offsets)
	}
	restartedAPI := &fakeAPI{results: []fakePollResult{{updates: []Update{update}}}}
	restarted := NewRuntime(Options{Root: root, Factory: func(string) API { return restartedAPI }, PollTimeout: time.Millisecond})
	var replayCount int
	restarted.SetResultHandler(func(context.Context, Update) error { replayCount++; return nil })
	if err := restarted.Reconcile(t.Context(), config.TelegramConfig{Enabled: true, AllowedUserIDs: []int64{42}}); err != nil {
		t.Fatal(err)
	}
	deadline = time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		offsets, _, _ := restartedAPI.snapshot()
		if len(offsets) > 0 {
			if offsets[0] != 11 {
				t.Fatalf("restart forgot last committed cursor: %v", offsets)
			}
			break
		}
		time.Sleep(time.Millisecond)
	}
	restarted.Stop()
	if replayCount != 0 {
		t.Fatalf("committed command replayed after restart: %d", replayCount)
	}
}

func TestTelegramCancelledHandlerNeverAcknowledgesAndRestartCanRetry(t *testing.T) {
	root := t.TempDir()
	if err := SetToken(root, "123456:test-token"); err != nil {
		t.Fatal(err)
	}
	update := Update{UpdateID: 12, Message: &Message{
		From: &User{ID: 42}, Chat: Chat{ID: 42, Type: "private"}, Text: "/status",
	}}
	api := &fakeAPI{results: []fakePollResult{{updates: []Update{update}}}}
	runtime := NewRuntime(Options{Root: root, Factory: func(string) API { return api }, StopTimeout: 100 * time.Millisecond})
	started := make(chan struct{})
	runtime.SetResultHandler(func(ctx context.Context, _ Update) error {
		close(started)
		<-ctx.Done()
		return ctx.Err()
	})
	if err := runtime.Reconcile(t.Context(), config.TelegramConfig{Enabled: true, AllowedUserIDs: []int64{42}}); err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("cancel test handler was not started")
	}
	runtime.Stop()
	if cursor, err := newInboundCursorStore(root, "123456:test-token", 1000).Load(); err != nil || cursor != 0 {
		t.Fatalf("cancelled handler committed cursor=%d err=%v", cursor, err)
	}
	second := NewRuntime(Options{Root: root, Factory: func(string) API { return &fakeAPI{results: []fakePollResult{{updates: []Update{update}}}} }, PollTimeout: time.Millisecond})
	count := make(chan struct{}, 1)
	second.SetResultHandler(func(context.Context, Update) error { count <- struct{}{}; return nil })
	if err := second.Reconcile(t.Context(), config.TelegramConfig{Enabled: true, AllowedUserIDs: []int64{42}}); err != nil {
		t.Fatal(err)
	}
	defer second.Stop()
	select {
	case <-count:
	case <-time.After(time.Second):
		t.Fatal("cancelled unacknowledged update was lost on restart")
	}
}

func TestTelegramStopTimeoutFencesStaleGenerationWithoutOverlappingPollers(t *testing.T) {
	root := t.TempDir()
	if err := SetToken(root, "123456:test-token"); err != nil {
		t.Fatal(err)
	}
	update := Update{UpdateID: 25, Message: &Message{
		From: &User{ID: 42}, Chat: Chat{ID: 42, Type: "private"}, Text: "/status",
	}}
	api := &fakeAPI{results: []fakePollResult{{updates: []Update{update}}, {updates: []Update{update}}}}
	runtime := NewRuntime(Options{
		Root: root, Factory: func(string) API { return api }, PollTimeout: time.Millisecond,
		StopTimeout: 12 * time.Millisecond, ReconnectDelay: func(int) time.Duration { return time.Millisecond },
	})
	entered := make(chan struct{})
	release := make(chan struct{})
	runtime.SetResultHandler(func(context.Context, Update) error {
		close(entered)
		<-release // Deliberately ignores cancellation.
		return nil
	})
	cfg := config.TelegramConfig{Enabled: true, AllowedUserIDs: []int64{42}}
	if err := runtime.Reconcile(t.Context(), cfg); err != nil {
		t.Fatal(err)
	}
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("old generation never entered handler")
	}
	runtime.Stop()
	if err := runtime.Reconcile(t.Context(), cfg); err == nil {
		t.Fatal("new polling generation started while stale worker remained alive")
	}
	if cursor, err := newInboundCursorStore(root, "123456:test-token", 1000).Load(); err != nil || cursor != 0 {
		t.Fatalf("stale handler committed a forbidden cursor: %d %v", cursor, err)
	}
	close(release)
	deadline := time.Now().Add(time.Second)
	for time.Now().Before(deadline) {
		runtime.mu.RLock()
		stopping := runtime.stopping
		runtime.mu.RUnlock()
		if stopping != nil {
			select {
			case <-stopping:
				goto drained
			default:
			}
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("old polling generation failed to exit after callback released")
drained:
	finished := make(chan struct{}, 1)
	runtime.SetResultHandler(func(context.Context, Update) error { finished <- struct{}{}; return nil })
	if err := runtime.Reconcile(t.Context(), cfg); err != nil {
		t.Fatalf("new polling generation remained blocked after old worker exited: %v", err)
	}
	defer runtime.Stop()
	select {
	case <-finished:
	case <-time.After(time.Second):
		t.Fatal("unacknowledged work was not handled by replacement generation")
	}
	deadline = time.Now().Add(time.Second)
	for runtime.Health().NextOffset != 26 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if offset := runtime.Health().NextOffset; offset != 26 {
		t.Fatalf("replacement generation failed to commit cursor: %d", offset)
	}
}
