package chatgptweb

import (
	"context"
	"errors"
	"os/exec"
	"strings"
	"testing"
	"time"
)

func TestUIPollChecksImmediatelyStopsOnSuccessAndHonorsDeadline(t *testing.T) {
	start := time.Now()
	count := 0
	if err := pollUI(context.Background(), time.Second, uiPollPopupInterval, func(context.Context) (bool, error) {
		count++
		return true, nil
	}); err != nil || count != 1 || time.Since(start) >= uiPollPopupInterval {
		t.Fatalf("poll missed immediate success: count=%d err=%v elapsed=%s", count, err, time.Since(start))
	}
	count = 0
	start = time.Now()
	if err := pollUI(context.Background(), 130*time.Millisecond, 50*time.Millisecond, func(context.Context) (bool, error) {
		count++
		return false, nil
	}); !errors.Is(err, context.DeadlineExceeded) || count < 2 || time.Since(start) > 400*time.Millisecond {
		t.Fatalf("poll did not stop at deadline: count=%d err=%v elapsed=%s", count, err, time.Since(start))
	}
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	count = 0
	if err := pollUI(ctx, time.Second, uiPollInputInterval, func(context.Context) (bool, error) {
		count++
		return true, nil
	}); !errors.Is(err, context.Canceled) || count != 0 {
		t.Fatalf("canceled poll evaluated page: count=%d err=%v", count, err)
	}
	marker := errors.New("ambiguous DOM")
	if err := pollUI(context.Background(), time.Second, uiPollControlInterval, func(context.Context) (bool, error) {
		return false, marker
	}); !errors.Is(err, marker) {
		t.Fatalf("poll suppressed ambiguity: %v", err)
	}
	if err := pollUI(context.Background(), 20*time.Millisecond, uiPollInputInterval, func(context.Context) (bool, error) {
		time.Sleep(30 * time.Millisecond)
		return true, nil
	}); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("poll accepted late success after deadline: %v", err)
	}
}

func TestPagePollingPreludeUsesBoundedConditionalChecks(t *testing.T) {
	text := pagePollingPrelude()
	for _, required := range []string{"const pollUI=async", "if(value)return value", "if(remaining<=0)return null", "Math.min(interval,remaining)"} {
		if !strings.Contains(text, required) {
			t.Fatalf("page poll missing %q", required)
		}
	}
}

func TestManagedPagePollingExpressionsParseAsJavaScript(t *testing.T) {
	if _, err := exec.LookPath("node"); err != nil {
		t.Skip("Node.js unavailable")
	}
	for _, tc := range []struct {
		name       string
		expression string
	}{
		{"explicit-model", configureControlsExpression("GPT-6")},
		{"free-think", configureFreeThinkExpression(true)},
		{"paid-picker", inspectPaidSliderExpression()},
		{"effort-menu", selectEffortMenuExpression(3, 1)},
		{"slider-adjust", adjustPaidSliderExpression(1, []float64{0, 1, 2})},
		{"popover-close", closeModelPopoverExpression()},
		{"onboarding", temporaryChatOnboardingExpression(true)},
		{"send", activateSendExpression("Fixture Connector", "task")},
		{"plain-send", activatePlainSendExpression("Fixture Connector", "task")},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cmd := exec.Command("node", "--check")
			cmd.Stdin = strings.NewReader(tc.expression)
			if output, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("invalid browser polling JavaScript: %v: %s", err, output)
			}
		})
	}
}
