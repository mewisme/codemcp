package application

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/capability"
)

func TestManagedAgentFailureHasCanonicalDesktopErrorSemantics(t *testing.T) {
	for _, tc := range []struct {
		name string
		err  error
		want ErrorCode
	}{
		{"not found", fmt.Errorf("wrapped: %w", managedagent.ErrAgentNotFound), ErrorNotFound},
		{"busy", managedagent.ErrAgentBusy, ErrorConflict},
		{"not idle", managedagent.ErrAgentNotIdle, ErrorConflict},
		{"closed", managedagent.ErrManagerClosed, ErrorUnavailable},
		{"unexpected", errors.New("secret diagnostic"), ErrorInternal},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := normalizeOperationError(capability.ManagedAgentGet, tc.err)
			if code := ErrorCodeOf(got); code != tc.want {
				t.Fatalf("error code=%s want %s", code, tc.want)
			}
		})
	}
}

func TestManagedAgentServiceBoundsWaitBeforeManagerAccess(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	service := NewManagedAgentService(nil, nil)
	_, err := service.Wait(context.Background(), ManagedAgentWaitInput{
		AgentID:   "agent_0123456789abcdef",
		TimeoutMS: int(managedagent.MaxWaitDuration/time.Millisecond) + 1,
	})
	if err == nil || !strings.Contains(err.Error(), "timeout_ms must be between 0 and 10000") {
		t.Fatalf("unbounded application wait error=%v", err)
	}
}

func TestManagedAgentServiceBoundsReasoningReadBeforeManagerAccess(t *testing.T) {
	service := NewManagedAgentService(nil, nil)
	_, err := service.Reasoning(context.Background(), ManagedAgentReasoningInput{
		AgentID: "agent_0123456789abcdef", TimeoutMS: int(managedagent.MaxWaitDuration/time.Millisecond) + 1,
	})
	if err == nil || !strings.Contains(err.Error(), "timeout_ms must be between 0 and 10000") {
		t.Fatalf("unbounded reasoning read error=%v", err)
	}
}
