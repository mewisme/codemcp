package telegram

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/go-telegram/bot/models"
)

const telegramMaxPollBody = 32 << 20

// The SDK's streaming update loop advances its local polling offset while
// enqueuing a batch, before our durable handler has acknowledged each update.
// Polling explicitly at the current committed offset avoids that early ACK.
// The SDK remains the source of Telegram models and outbound API operations.
func (client *apiClient) GetUpdates(ctx context.Context, offset int64, limit int, timeout time.Duration) ([]Update, error) {
	if client == nil || client.initErr != nil || client.bot == nil || client.httpClient == nil {
		return nil, errors.New("telegram bot transport is unavailable")
	}
	if limit <= 0 || limit > maxUpdatesPerPoll {
		limit = maxUpdatesPerPoll
	}
	seconds := int(timeout.Seconds())
	if seconds < 0 {
		seconds = 0
	}
	if seconds > 50 {
		seconds = 50
	}
	params, err := json.Marshal(map[string]any{
		"offset": offset, "limit": limit, "timeout": seconds,
		"allowed_updates": []string{"message", "callback_query"},
	})
	if err != nil {
		return nil, err
	}
	base := strings.TrimRight(client.serverURL, "/")
	if base == "" {
		base = "https://api.telegram.org"
	}
	request, err := http.NewRequestWithContext(nonNilContext(ctx), http.MethodPost,
		base+"/bot"+client.token+"/getUpdates", bytes.NewReader(params))
	if err != nil {
		return nil, err
	}
	request.Header.Set("Content-Type", "application/json")
	response, err := client.httpClient.Do(request)
	if err != nil {
		// net/http wraps the full URL in url.Error; never expose the bot
		// credential as part of an operator-facing transport error.
		if ctx != nil && ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, &transportError{Class: transportErrorTransport}
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, telegramMaxPollBody+1))
	if err != nil {
		return nil, &transportError{Class: transportErrorTransport}
	}
	if len(body) > telegramMaxPollBody {
		return nil, errors.New("telegram polling response exceeds size limit")
	}
	var parsed struct {
		OK         bool              `json:"ok"`
		Result     []json.RawMessage `json:"result"`
		ErrorCode  int               `json:"error_code"`
		Parameters struct {
			RetryAfter int `json:"retry_after"`
		} `json:"parameters"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, errors.New("invalid telegram polling response")
	}
	if !parsed.OK || response.StatusCode < 200 || response.StatusCode >= 300 {
		class := transportErrorTransport
		switch parsed.ErrorCode {
		case http.StatusTooManyRequests:
			class = transportErrorRateLimited
		case http.StatusUnauthorized:
			class = transportErrorUnauthorized
		case http.StatusForbidden:
			class = transportErrorForbidden
		case http.StatusBadRequest:
			class = transportErrorBadRequest
		case http.StatusConflict:
			class = transportErrorConflict
		}
		retry := time.Duration(parsed.Parameters.RetryAfter) * time.Second
		if retry > maxDeliveryRetryAfter {
			retry = maxDeliveryRetryAfter
		}
		return nil, &transportError{Class: class, RetryAfter: retry}
	}
	if len(parsed.Result) > maxUpdatesPerPoll {
		return nil, fmt.Errorf("telegram polling response has too many updates: %d", len(parsed.Result))
	}
	updates := make([]Update, 0, len(parsed.Result))
	for _, raw := range parsed.Result {
		var value models.Update
		if err := json.Unmarshal(raw, &value); err != nil {
			var header struct {
				UpdateID int64 `json:"update_id"`
			}
			if json.Unmarshal(raw, &header) != nil || header.UpdateID <= 0 {
				return nil, errors.New("telegram polling update has no valid update_id")
			}
			// A wire-incompatible update with a readable ID is an explicit
			// discard, not an unbounded retry of the same malformed batch.
			updates = append(updates, Update{UpdateID: header.UpdateID})
			continue
		}
		if value.ID <= 0 {
			return nil, errors.New("telegram polling update has no valid update_id")
		}
		updates = append(updates, updateFromModel(&value))
	}
	return updates, nil
}
