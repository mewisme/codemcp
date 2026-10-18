package shell

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

var ErrAgentResourcesClosed = errors.New("managed agent shell resources have been cleaned up")

var agentIDPattern = regexp.MustCompile(`^agent_[0-9a-f]{16}$`)

type AgentIdentity struct {
	ID         string
	Session    string
	Generation uint64
}

func (a AgentIdentity) key() string {
	if a.Session != "" {
		if a.ID != "" || a.Generation != 1 || len(a.Session) != 64 ||
			strings.Trim(a.Session, "0123456789abcdef") != "" {
			return ""
		}
		return "session:" + a.Session
	}
	if !agentIDPattern.MatchString(a.ID) || a.Generation == 0 {
		return ""
	}
	return fmt.Sprintf("%s:attempt:%d", a.ID, a.Generation)
}

type agentContextKey struct{}

// WithAgentIdentity must only be called with trusted transport session
// identity or an active managed-agent claim, never business arguments.
func WithAgentIdentity(ctx context.Context, identity AgentIdentity) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	if identity.key() == "" {
		return ctx
	}
	return context.WithValue(ctx, agentContextKey{}, identity)
}

func AgentIdentityFromContext(ctx context.Context) (AgentIdentity, bool) {
	if ctx == nil {
		return AgentIdentity{}, false
	}
	value, ok := ctx.Value(agentContextKey{}).(AgentIdentity)
	return value, ok && value.key() != ""
}

func agentKey(ctx context.Context) string {
	identity, ok := AgentIdentityFromContext(ctx)
	if !ok {
		return ""
	}
	return identity.key()
}
