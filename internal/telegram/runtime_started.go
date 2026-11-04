package telegram

import (
	"context"
	"errors"
	"fmt"
	"os"
	"time"
)

func (runtime *Runtime) NotifyRuntimeStarted(ctx context.Context) error {
	if runtime == nil {
		return nil
	}
	runtime.mu.RLock()
	ready := runtime.health.Running && !runtime.health.SetupMode && runtime.config.Enabled
	recipients := append([]int64(nil), runtime.config.AllowedUserIDs...)
	runtime.mu.RUnlock()
	if !ready || len(recipients) == 0 {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	screen := Screen{Rich: BuildRichPresentation(
		RichBlock{Kind: RichHeading, Title: "CodeMCP started"},
		StateBlock(ToneSuccess, "Runtime started", ""),
		FieldsBlock("Process",
			[]string{"PID", fmt.Sprint(os.Getpid())},
			[]string{"Started", time.Now().UTC().Format(time.RFC3339)},
		),
	)}
	var result error
	for _, chatID := range recipients {
		if chatID <= 0 {
			continue
		}
		if _, err := runtime.SendRichMessageToTopic(ctx, chatID, TopicRuntime, screen, RichMessageOptions{}); err != nil {
			result = errors.Join(result, fmt.Errorf("notify authorized Telegram chat %d: %w", chatID, err))
		}
	}
	return result
}
