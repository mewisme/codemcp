package telegram

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/config"
)

func TestRuntimeStartupNotificationUsesRuntimeTopic(t *testing.T) {
	root := t.TempDir()
	api := &topicTestAPI{}
	topics := newTopicStore(root)
	if err := topics.put(42, TopicRuntime, 71); err != nil {
		t.Fatal(err)
	}
	runtime := &Runtime{
		root: root, api: api, topics: topics,
		config: config.TelegramConfig{Enabled: true, AllowedUserIDs: []int64{42}},
		health: Health{Running: true, TopicsEffective: true},
	}
	if err := runtime.NotifyRuntimeStarted(t.Context()); err != nil {
		t.Fatal(err)
	}
	if len(api.richThreadIDs) != 1 || api.richThreadIDs[0] != 71 || len(api.richGeneralScreens) != 0 {
		t.Fatalf("startup notification delivery: topic=%v general=%d", api.richThreadIDs, len(api.richGeneralScreens))
	}
	if got := RichFallback(api.richThreadScreens[0].Rich).Text; !strings.Contains(got, "Runtime started") {
		t.Fatalf("unexpected startup message: %q", got)
	}
	if _, err := os.Stat(filepath.Join(root, "telegram-operation-messages.json")); !os.IsNotExist(err) {
		t.Fatalf("restart handoff status should not be created: %v", err)
	}
}

func TestRuntimeStartupNotificationSkipsDisabledAndFallsBackWithoutTopics(t *testing.T) {
	api := &topicTestAPI{}
	runtime := &Runtime{api: api, config: config.TelegramConfig{AllowedUserIDs: []int64{42}}, health: Health{Running: true}}
	if err := runtime.NotifyRuntimeStarted(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(api.richGeneralScreens) != 0 {
		t.Fatal("disabled Telegram received startup notification")
	}
	runtime.config.Enabled = true
	if err := runtime.NotifyRuntimeStarted(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(api.richGeneralScreens) != 1 {
		t.Fatalf("expected fallback to authorized chat, got %d", len(api.richGeneralScreens))
	}
	runtime.health.Running = false
	if err := runtime.NotifyRuntimeStarted(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(api.richGeneralScreens) != 1 {
		t.Fatal("stopped Telegram received another notification")
	}
}
