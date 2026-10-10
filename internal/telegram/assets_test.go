package telegram

import (
	"bytes"
	"errors"
	"strings"
	"testing"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/notification"
)

func TestPublishScreenshotToAuthorizedAssetTopics(t *testing.T) {
	api := &topicTestAPI{}
	store := newTopicStore(t.TempDir())
	for _, entry := range []struct {
		user   int64
		thread int
	}{{42, 201}, {43, 202}, {99, 999}} {
		if err := store.put(entry.user, TopicAssets, entry.thread); err != nil {
			t.Fatal(err)
		}
	}
	runtime := &Runtime{
		api: api, topics: store,
		config: config.TelegramConfig{Enabled: true, TopicsEnabled: true, AllowedUserIDs: []int64{42, 43}},
		health: Health{Running: true, Enabled: true, AuthorizationConfigured: true, TopicsEffective: true},
	}
	data := []byte("fake encoded png")
	if err := runtime.PublishScreenshot(t.Context(), "ws_1", "window", data, "image/png"); err != nil {
		t.Fatal(err)
	}
	if got := len(api.documentThreadIDs); got != 2 || api.documentThreadIDs[0] != 201 || api.documentThreadIDs[1] != 202 {
		t.Fatalf("deliveries=%v want [201 202]", api.documentThreadIDs)
	}
	for index, chatID := range []int64{42, 43} {
		upload := api.documentUploads[index]
		if api.documentChatIDs[index] != chatID || !upload.ProtectContent ||
			!strings.HasPrefix(upload.FileName, "screenshot-") ||
			!strings.HasSuffix(upload.FileName, ".png") ||
			upload.ContentType != "image/png" ||
			!bytes.Equal(upload.Data, data) || !strings.Contains(upload.Caption, "ws_1") {
			t.Fatalf("delivery %d: chat=%d upload=%#v", index, api.documentChatIDs[index], upload)
		}
	}
	if len(api.generalSends) != 0 {
		t.Fatal("assets must never be forwarded to General chat")
	}
}

func TestPublishAssetRequiresEnabledProvisionedTopic(t *testing.T) {
	api := &topicTestAPI{}
	store := newTopicStore(t.TempDir())
	runtime := &Runtime{
		api: api, topics: store,
		config: config.TelegramConfig{Enabled: true, TopicsEnabled: true, AllowedUserIDs: []int64{42}},
		health: Health{Running: true, Enabled: true, AuthorizationConfigured: true, TopicsEffective: true},
	}
	upload := DocumentUpload{FileName: "recording.mp4", ContentType: "video/mp4", Data: []byte("bytes")}
	if err := runtime.PublishAsset(t.Context(), upload); err == nil {
		t.Fatal("missing Assets topic should fail closed")
	}
	if len(api.documentThreadIDs) != 0 || len(api.generalSends) != 0 {
		t.Fatal("unprovisioned assets leaked into Telegram")
	}
	if err := store.put(42, TopicAssets, 707); err != nil {
		t.Fatal(err)
	}
	runtime.health.TopicsEffective = false
	if err := runtime.PublishAsset(t.Context(), upload); !errors.Is(err, notification.ErrProviderUnavailable) {
		t.Fatalf("disabled topics: %v", err)
	}
	runtime.health.TopicsEffective = true
	runtime.config.Enabled = false
	if err := runtime.PublishAsset(t.Context(), upload); !errors.Is(err, notification.ErrProviderUnavailable) {
		t.Fatalf("disabled Telegram: %v", err)
	}
	runtime.config.Enabled = true
	if err := runtime.PublishAsset(t.Context(), upload); err != nil {
		t.Fatal(err)
	}
	if len(api.documentThreadIDs) != 1 || api.documentThreadIDs[0] != 707 {
		t.Fatalf("document destinations=%v", api.documentThreadIDs)
	}
}

func TestPublishAssetDeletedTopicNeverFallsBackToGeneral(t *testing.T) {
	api := &topicTestAPI{threadErr: &transportError{Class: transportErrorBadRequest}}
	store := newTopicStore(t.TempDir())
	if err := store.put(42, TopicAssets, 121); err != nil {
		t.Fatal(err)
	}
	runtime := &Runtime{
		api: api, topics: store,
		config: config.TelegramConfig{Enabled: true, TopicsEnabled: true, AllowedUserIDs: []int64{42}},
		health: Health{Running: true, Enabled: true, AuthorizationConfigured: true, TopicsEffective: true},
	}
	upload := DocumentUpload{FileName: "capture.png", ContentType: "image/png", Data: []byte("bytes")}
	if err := runtime.PublishAsset(t.Context(), upload); err == nil {
		t.Fatal("deleted topic should return an error")
	}
	if store.get(42, TopicAssets) != 0 {
		t.Fatal("stale Assets topic was not invalidated")
	}
	if len(api.generalSends) != 0 || len(api.documentUploads) != 0 {
		t.Fatal("sensitive asset was delivered outside Assets")
	}
}

func TestOutboundMediaAcceptedWithoutExpandingInboundTrust(t *testing.T) {
	for _, item := range []struct{ file, mime string }{
		{"capture.png", "image/png"},
		{"capture.jpg", "image/jpeg"},
		{"clip.mp4", "video/mp4"},
		{"clip.webm", "video/webm"},
		{"document.pdf", "application/pdf"},
		{"archive.zip", "application/zip"},
		{"report.json", "application/json"},
	} {
		if err := ValidateDocumentUpload(DocumentUpload{FileName: item.file, ContentType: item.mime, Data: []byte("a")}); err != nil {
			t.Fatalf("outbound %s: %v", item.file, err)
		}
	}
	for _, item := range []struct{ file, mime string }{
		{"danger.exe", "application/octet-stream"},
		{"capture.png", "application/octet-stream"},
		{"clip.mp4", "image/png"},
		{"../../capture.png", "image/png"},
	} {
		if err := ValidateDocumentUpload(DocumentUpload{FileName: item.file, ContentType: item.mime, Data: []byte("a")}); err == nil {
			t.Fatalf("unsafe outbound asset accepted: %s", item.file)
		}
	}
	if err := ValidateDocument(Document{FileID: "safe-id", FileName: "clip.mp4", MimeType: "video/mp4", FileSize: 3}); err == nil {
		t.Fatal("new outbound types must not authorize inbound files")
	}
	if err := ValidateDocumentUpload(DocumentUpload{FileName: "capture.png", ContentType: "image/png", Data: make([]byte, MaxFileTransferBytes+1)}); err != nil {
		t.Fatalf("outbound asset over the 20 MiB download limit was rejected: %v", err)
	}
	if err := validateTelegramUploadSize(MaxFileUploadBytes + 1); err == nil {
		t.Fatal("oversized asset upload accepted")
	}
}
