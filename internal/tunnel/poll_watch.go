package tunnel

import (
	"context"
	"fmt"
	"strconv"
	"strings"
	"time"

	"go.mewis.me/codemcp/internal/logger"
)

// The embedded OpenAI SDK does not expose its continuous PollHealth snapshot.
// Consume only its known structured poll lifecycle logs, never raw error text.
// The local logger already parses the SDK's slog text into typed events.
type tunnelPollHealthSink struct{ client *Client }

func (s *tunnelPollHealthSink) WriteEvent(event logger.Event) error {
	if s == nil || s.client == nil || event.Component != "TUNNEL" {
		return nil
	}
	switch event.Message {
	case "poll failed; backing off", "poll timed out; backing off":
		code := ""
		status := 0
		for _, field := range event.Fields {
			switch field.Key {
			case "error_code":
				if value, ok := field.Value.(string); ok {
					code = strings.TrimSpace(value)
				}
			case "status_code":
				status, _ = strconv.Atoi(fmt.Sprint(field.Value))
			}
		}
		s.client.observePollFailure(code, status)
	case "poller recovered; polling operational":
		s.client.observePollRecovery()
	}
	return nil
}

func (c *Client) resetPollHealthLocked() {
	c.pollFailureSince = time.Time{}
	c.pollFailures = 0
	c.pollFailureCode = ""
	c.pollFailureStatus = 0
}

func (c *Client) observePollFailure(code string, status int) {
	c.mu.Lock()
	if c.sessionCtx == nil || !c.running || c.stopping || c.restarting {
		c.mu.Unlock()
		return
	}
	if c.pollFailureSince.IsZero() {
		c.pollFailureSince = time.Now()
	}
	c.pollFailures++
	c.pollFailureCode = code
	c.pollFailureStatus = status
	wake := c.pollWake
	c.mu.Unlock()
	if wake != nil {
		select {
		case wake <- struct{}{}:
		default:
		}
	}
}

func (c *Client) observePollRecovery() {
	c.mu.Lock()
	if c.sessionCtx != nil && c.running && !c.stopping {
		c.resetPollHealthLocked()
	}
	c.mu.Unlock()
}

func (c *Client) watchPollHealth(session uint64, parent context.Context, wake <-chan struct{}) {
	c.mu.RLock()
	interval := c.pollWatchInterval
	c.mu.RUnlock()
	if interval <= 0 {
		interval = 10 * time.Second
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-parent.Done():
			return
		case <-wake:
		case <-ticker.C:
		}
		c.mu.RLock()
		if c.session != session || !c.running || c.stopping || c.restarting || c.recovering || c.pollFailureSince.IsZero() {
			c.mu.RUnlock()
			continue
		}
		code := c.pollFailureCode
		status := c.pollFailureStatus
		staleAfter := c.pollStaleAfter
		if staleAfter <= 0 {
			staleAfter = 120 * time.Second
		}
		stale := time.Since(c.pollFailureSince) >= staleAfter
		fatal := code == "tunnel_client_not_seen" || code == "tunnel_client_not_connected"
		generation := c.generation
		c.mu.RUnlock()
		// Credentials, invalid requests, and rate limits need their own
		// remediation. Restarting would just prolong backoff or loop forever.
		if (status >= 400 && status < 500 && !fatal) || (!fatal && !stale) {
			continue
		}
		if status == 401 || status == 403 {
			continue
		}
		reason := "control-plane polling failures exceeded recovery threshold"
		if fatal {
			reason = "control-plane reported " + code
		}
		c.recoverGeneration(session, generation, parent, reason)
	}
}
