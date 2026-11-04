package telegram

import (
	"context"
	"errors"
	"fmt"
	"os"
	"time"
)

func (runtime *Runtime) NotifyServerReady(ctx context.Context) error {
	if runtime == nil {
		return nil
	}
	runtime.mu.RLock()
	enabled := runtime.config.Enabled
	ready := runtime.health.Running && !runtime.health.SetupMode
	recipients := append([]int64(nil), runtime.config.AllowedUserIDs...)
	runtime.mu.RUnlock()
	if !enabled || len(recipients) == 0 {
		return nil
	}
	if !ready {
		return errors.New("telegram is unavailable for the server-ready notification")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	screen := Screen{Rich: BuildRichPresentation(
		RichBlock{Kind: RichHeading, Title: "CodeMCP ready"},
		StateBlock(ToneSuccess, "Server ready", ""),
		FieldsBlock("Process",
			[]string{"PID", fmt.Sprint(os.Getpid())},
			[]string{"Ready at", time.Now().UTC().Format(time.RFC3339)},
		),
	)}
	var result error
	for _, chatID := range recipients {
		if chatID <= 0 {
			continue
		}
		var sendErr error
		for attempt := 0; attempt < 3; attempt++ {
			if err := ctx.Err(); err != nil {
				return errors.Join(result, err)
			}
			_, sendErr = runtime.SendRichMessageToTopic(ctx, chatID, TopicRuntime, screen, RichMessageOptions{})
			if sendErr == nil {
				break
			}
			kind := transportErrorKind(sendErr)
			if attempt == 2 || kind == transportErrorForbidden || kind == transportErrorUnauthorized || kind == transportErrorBadRequest {
				break
			}
			if err := waitContext(ctx, time.Duration(attempt+1)*250*time.Millisecond); err != nil {
				return errors.Join(result, err)
			}
		}
		if sendErr != nil {
			result = errors.Join(result, fmt.Errorf("notify authorized Telegram chat %d: %w", chatID, sendErr))
		}
	}
	return result
}
