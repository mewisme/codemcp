package tunnel

import (
	"time"

	"go.mewis.me/codemcp/internal/logger"
)

// Observe SDK poll lifecycle logs for status only; polling failures must not
// restart the tunnel generation. The SDK owns control-plane reconnection.
type tunnelPollHealthSink struct{ client *Client }

func (s *tunnelPollHealthSink) WriteEvent(event logger.Event) error {
	if s == nil || s.client == nil || event.Component != "TUNNEL" {
		return nil
	}
	switch event.Message {
	case "poll failed; backing off", "poll timed out; backing off":
		s.client.observePollFailure()
	case "poller recovered; polling operational":
		s.client.observePollRecovery()
	}
	return nil
}

func (c *Client) resetPollHealthLocked() {
	c.pollFailureSince = time.Time{}
	c.pollFailures = 0
}

func (c *Client) observePollFailure() {
	c.mu.Lock()
	if c.sessionCtx == nil || !c.running || c.stopping || c.restarting {
		c.mu.Unlock()
		return
	}
	if c.pollFailureSince.IsZero() {
		c.pollFailureSince = time.Now()
	}
	c.pollFailures++
	c.mu.Unlock()
}

func (c *Client) observePollRecovery() {
	c.mu.Lock()
	if c.sessionCtx != nil && c.running && !c.stopping {
		c.resetPollHealthLocked()
	}
	c.mu.Unlock()
}
