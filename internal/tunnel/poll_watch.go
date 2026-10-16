package tunnel

import (
	"bytes"
	"fmt"
	"io"
	"strconv"
	"strings"
	"sync"
	"time"

	"go.mewis.me/codemcp/internal/logger"
)

// Observe SDK poll lifecycle logs for status only; polling failures must not
// restart the tunnel generation. The SDK owns control-plane reconnection.
type tunnelPollHealthSink struct{ client *Client }

// The SDK exposes completed empty polls only at DEBUG. Forward these two
// diagnostic messages without enabling unrelated DEBUG payloads in CodeMCP.
type pollLogWriter struct {
	mu      sync.Mutex
	next    io.Writer
	pending []byte
}

func (w *pollLogWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.pending = append(w.pending, p...)
	for {
		end := bytes.IndexByte(w.pending, '\n')
		if end < 0 {
			break
		}
		line := w.pending[:end+1]
		if !bytes.Contains(line, []byte("level=DEBUG")) ||
			bytes.Contains(line, []byte(`msg="poll cycle started"`)) ||
			bytes.Contains(line, []byte(`msg="poll cycle complete"`)) {
			if _, err := w.next.Write(line); err != nil {
				return 0, err
			}
		}
		w.pending = w.pending[end+1:]
	}
	if len(w.pending) > 64<<10 {
		w.pending = nil
	}
	return len(p), nil
}

func (s *tunnelPollHealthSink) WriteEvent(event logger.Event) error {
	if s == nil || s.client == nil || event.Component != "TUNNEL" {
		return nil
	}
	if event.Time.IsZero() {
		event.Time = time.Now()
	}
	switch event.Message {
	case "poll cycle started":
		s.client.observePollAttempt(event.Time)
	case "poll cycle complete", "poller recovered; polling operational":
		s.client.observePollSuccess(event.Time)
	case "poll failed; backing off", "poll timed out; backing off":
		code, requestID, status := "", "", 0
		for _, field := range event.Fields {
			switch field.Key {
			case "error_code":
				code, _ = field.Value.(string)
			case "status_code":
				status, _ = strconv.Atoi(fmt.Sprint(field.Value))
			case "tunnel_request_id":
				requestID, _ = field.Value.(string)
			}
		}
		s.client.observePollFailure(event.Time, strings.TrimSpace(code), status, strings.TrimSpace(requestID))
	}
	return nil
}

func (c *Client) resetPollHealthLocked() {
	c.pollFailureSince = time.Time{}
	c.pollFailures = 0
	c.pollErrorCode = ""
	c.pollHTTPStatus = 0
	c.pollRequestID = ""
}

func (c *Client) observePollAttempt(at time.Time) {
	c.mu.Lock()
	if c.sessionCtx != nil && c.running && !c.stopping && !c.restarting {
		c.pollLastAttempt = at.UTC()
	}
	c.mu.Unlock()
}

func (c *Client) observePollFailure(at time.Time, code string, status int, requestID string) {
	c.mu.Lock()
	if c.sessionCtx == nil || !c.running || c.stopping || c.restarting {
		c.mu.Unlock()
		return
	}
	if c.pollFailureSince.IsZero() {
		c.pollFailureSince = at.UTC()
	}
	c.pollFailures++
	c.pollErrorCode, c.pollHTTPStatus, c.pollRequestID = publicDiagnostic(code), status, publicDiagnostic(requestID)
	c.mu.Unlock()
}

func (c *Client) observePollSuccess(at time.Time) {
	c.mu.Lock()
	if c.sessionCtx != nil && c.running && !c.stopping && !c.restarting {
		c.pollLastSuccess = at.UTC()
		c.resetPollHealthLocked()
	}
	c.mu.Unlock()
}
