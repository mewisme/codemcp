package telegram

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"go.mewis.me/codemcp/internal/notification"
)

// PublishAsset sends approved raw bytes only to authorized private Telegram
// users with a provisioned Assets topic. It never falls back to General chat.
func (runtime *Runtime) PublishAsset(ctx context.Context, upload DocumentUpload) error {
	if runtime == nil {
		return notification.ErrProviderUnavailable
	}
	if err := ValidateDocumentUpload(upload); err != nil {
		return err
	}
	runtime.mu.RLock()
	api, topics := runtime.api, runtime.topics
	users := append([]int64(nil), runtime.config.AllowedUserIDs...)
	available := runtime.health.Running && runtime.health.Enabled && runtime.config.Enabled && runtime.health.AuthorizationConfigured &&
		!runtime.health.SetupMode && runtime.health.TopicsEffective && runtime.config.TopicsEnabled
	runtime.mu.RUnlock()
	if !available || topics == nil || api == nil || len(users) == 0 {
		return notification.ErrProviderUnavailable
	}
	transport, ok := api.(TopicAPI)
	if !ok {
		return notification.ErrProviderUnavailable
	}
	var result error
	for _, userID := range users {
		threadID := topics.get(userID, TopicAssets)
		if threadID <= 0 {
			result = errors.Join(result, fmt.Errorf("telegram Assets topic is unavailable for authorized user"))
			continue
		}
		err := runtime.deliver(ctx, func() error {
			return transport.SendDocumentThread(ctx, userID, threadID, upload)
		})
		if kind := transportErrorKind(err); kind == transportErrorBadRequest || kind == transportErrorNotFound {
			runtime.invalidateManagedTopic(userID, TopicAssets)
		}
		result = errors.Join(result, err)
	}
	return result
}

// PublishScreenshot is the screenshot-tool-specific outbound adapter. Other
// generated media can reuse PublishAsset with the appropriate MIME type.
func (runtime *Runtime) PublishScreenshot(ctx context.Context, workspaceID, target string, data []byte, mimeType string) error {
	ext := ""
	switch mimeType {
	case "image/png":
		ext = ".png"
	case "image/jpeg":
		ext = ".jpg"
	default:
		return errors.New("unsupported screenshot media type")
	}
	caption := fmt.Sprintf("CodeMCP screenshot | %s | workspace %s", strings.TrimSpace(target), strings.TrimSpace(workspaceID))
	return runtime.PublishAsset(ctx, DocumentUpload{
		FileName:    fmt.Sprintf("screenshot-%s%s", time.Now().UTC().Format("20060102-150405.000"), ext),
		ContentType: mimeType, Data: data, Caption: caption, ProtectContent: true,
	})
}
