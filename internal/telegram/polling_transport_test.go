package telegram

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestTelegramManualPollingUsesExactCommittedOffsetAndAllowedUpdates(t *testing.T) {
	var mu sync.Mutex
	var offsets []int64
	var allowed [][]string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/getUpdates") || r.Method != http.MethodPost {
			http.Error(w, "unexpected path", http.StatusNotFound)
			return
		}
		var request struct {
			Offset  int64    `json:"offset"`
			Limit   int      `json:"limit"`
			Allowed []string `json:"allowed_updates"`
		}
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Errorf("poll request parse: %v", err)
			return
		}
		if request.Limit != maxUpdatesPerPoll {
			t.Errorf("poll limit=%d", request.Limit)
		}
		mu.Lock()
		offsets = append(offsets, request.Offset)
		allowed = append(allowed, request.Allowed)
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok": true, "result": []any{
				map[string]any{"update_id": 12, "message": map[string]any{"message_id": "malformed"}},
				map[string]any{"update_id": 13, "message": map[string]any{
					"message_id": 1, "from": map[string]any{"id": 42, "first_name": "Bot"},
					"chat": map[string]any{"id": 42, "type": "private"}, "text": "/status",
				}},
			},
		})
	}))
	defer server.Close()
	client := newAPIClientWithOptions("123456:test-token", time.Second, server.URL, server.Client())
	for _, next := range []int64{0, 14} {
		updates, err := client.GetUpdates(t.Context(), next, maxUpdatesPerPoll, time.Second)
		if err != nil || len(updates) != 2 || updates[0].UpdateID != 12 ||
			updates[0].Message != nil || updates[1].UpdateID != 13 || updates[1].Message == nil {
			t.Fatalf("poll updates=%#v err=%v", updates, err)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if !reflect.DeepEqual(offsets, []int64{0, 14}) {
		t.Fatalf("transport advanced Telegram offset without caller commit: %v", offsets)
	}
	for _, value := range allowed {
		if !reflect.DeepEqual(value, []string{"message", "callback_query"}) {
			t.Fatalf("poll allowed updates=%v", value)
		}
	}
}

func TestTelegramManualPollingHonorsRetryAfterAndRejectsUnknownMalformedID(t *testing.T) {
	for _, test := range []struct {
		name      string
		code      int
		payload   map[string]any
		wantClass transportErrorClass
		wantAfter time.Duration
	}{
		{"rate-limited", http.StatusTooManyRequests,
			map[string]any{"ok": false, "error_code": 429, "parameters": map[string]any{"retry_after": 2}},
			transportErrorRateLimited, 2 * time.Second},
		{"unauthorized", http.StatusUnauthorized,
			map[string]any{"ok": false, "error_code": 401}, transportErrorUnauthorized, 0},
	} {
		t.Run(test.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(test.code)
				_ = json.NewEncoder(w).Encode(test.payload)
			}))
			defer server.Close()
			client := newAPIClientWithOptions("123456:test-token", time.Second, server.URL, server.Client())
			_, err := client.GetUpdates(t.Context(), 7, 10, time.Second)
			var typed *transportError
			if !errors.As(err, &typed) || typed.Class != test.wantClass ||
				typed.RetryAfter != test.wantAfter {
				t.Fatalf("poll error=%#v", err)
			}
		})
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok": true, "result": []any{map[string]any{"message": map[string]any{"invalid": true}}},
		})
	}))
	defer server.Close()
	client := newAPIClientWithOptions("123456:test-token", time.Second, server.URL, server.Client())
	if _, err := client.GetUpdates(t.Context(), 7, 100, time.Second); err == nil {
		t.Fatal("malformed update without identity was silently acknowledged")
	}
}

func TestTelegramManualPollingCancellationDoesNotExposeToken(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	defer server.Close()
	defer close(release)
	client := newAPIClientWithOptions("123456:SECRET-NEVER-EXPOSE", time.Second, server.URL, server.Client())
	ctx, cancel := context.WithCancel(t.Context())
	result := make(chan error, 1)
	go func() {
		_, err := client.GetUpdates(ctx, 0, maxUpdatesPerPoll, time.Second)
		result <- err
	}()
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("poll did not reach request")
	}
	cancel()
	select {
	case err := <-result:
		if !errors.Is(err, context.Canceled) || strings.Contains(err.Error(), "SECRET-NEVER-EXPOSE") {
			t.Fatalf("poll cancellation error leaked secret or ignored context: %v", err)
		}
	case <-time.After(time.Second):
		t.Fatal("HTTP polling did not stop on cancellation")
	}
}
