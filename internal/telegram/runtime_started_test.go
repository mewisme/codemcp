package telegram

import (
	"context"
	"errors"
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
	if err := runtime.NotifyServerReady(t.Context()); err != nil {
		t.Fatal(err)
	}
	if len(api.richThreadIDs) != 1 || api.richThreadIDs[0] != 71 || len(api.richGeneralScreens) != 0 {
		t.Fatalf("startup notification delivery: topic=%v general=%d", api.richThreadIDs, len(api.richGeneralScreens))
	}
	if got := RichFallback(api.richThreadScreens[0].Rich).Text; !strings.Contains(got, "Server ready") {
		t.Fatalf("unexpected startup message: %q", got)
	}
	if _, err := os.Stat(filepath.Join(root, "telegram-operation-messages.json")); !os.IsNotExist(err) {
		t.Fatalf("restart handoff status should not be created: %v", err)
	}
}

func TestRuntimeStartupNotificationSkipsDisabledAndFallsBackWithoutTopics(t *testing.T) {
	api := &topicTestAPI{}
	runtime := &Runtime{api: api, config: config.TelegramConfig{AllowedUserIDs: []int64{42}}, health: Health{Running: true}}
	if err := runtime.NotifyServerReady(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(api.richGeneralScreens) != 0 {
		t.Fatal("disabled Telegram received startup notification")
	}
	runtime.config.Enabled = true
	if err := runtime.NotifyServerReady(context.Background()); err != nil {
		t.Fatal(err)
	}
	if len(api.richGeneralScreens) != 1 {
		t.Fatalf("expected fallback to authorized chat, got %d", len(api.richGeneralScreens))
	}
	runtime.health.Running = false
	if err := runtime.NotifyServerReady(context.Background()); err == nil {
		t.Fatal("enabled but stopped Telegram should report unavailable delivery")
	}
	if len(api.richGeneralScreens) != 1 {
		t.Fatal("stopped Telegram received another notification")
	}
}

type flakyReadyAPI struct {
	*topicTestAPI
	failures int
	attempts int
}

func (api *flakyReadyAPI) SendRichMessageThread(ctx context.Context, chatID int64, threadID int, screen Screen, options RichMessageOptions) (int64, error) {
	api.attempts++
	if api.attempts <= api.failures {
		return 0, errors.New("temporary Telegram outage")
	}
	return api.topicTestAPI.SendRichMessageThread(ctx, chatID, threadID, screen, options)
}

func TestServerReadyNotificationRetriesTransientDeliveryWithoutDuplicate(t *testing.T) {
	root := t.TempDir()
	api := &flakyReadyAPI{topicTestAPI: &topicTestAPI{}, failures: 2}
	topics := newTopicStore(root)
	if err := topics.put(42, TopicRuntime, 71); err != nil {
		t.Fatal(err)
	}
	runtime := &Runtime{
		root: root, api: api, topics: topics,
		config: config.TelegramConfig{Enabled: true, AllowedUserIDs: []int64{42}},
		health: Health{Running: true, TopicsEffective: true},
	}
	if err := runtime.NotifyServerReady(t.Context()); err != nil {
		t.Fatal(err)
	}
	if api.attempts != 3 || len(api.richThreadIDs) != 1 || api.richThreadIDs[0] != 71 {
		t.Fatalf("attempts=%d delivered=%v", api.attempts, api.richThreadIDs)
	}
}
