package chatgptweb

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

func freeReadyTab() *driverFakeTab {
	tab := readyComposerTurnTab()
	pressed := false
	tab.probe = controlCapabilities{
		Origin: "https://chatgpt.com", ComposerCount: 1,
		ThinkControlCount: 1, ThinkPressed: &pressed,
	}
	return tab
}

func TestFreeThinkIntentChangesOnlyStandaloneControl(t *testing.T) {
	for _, tc := range []struct {
		name         string
		prompt       string
		wantEnabled  bool
		modelControl bool
	}{
		{"question low enables Think", "What is Go?", true, false},
		{"audit medium on", "Audit runtime connectivity", true, false},
		{"architecture high on", "Implement a cross-module architecture migration", true, false},
		{"Free Think alongside limited model control", "Audit runtime connectivity", true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tab := freeReadyTab()
			if tc.modelControl {
				tab.probe.ModelControlCount = 1
			}
			tab.attachText = tc.prompt
			driver := testDriver(t, tab)
			result, err := driver.Start(context.Background(), TurnRequest{Prompt: tc.prompt})
			if err != nil || result.State != TurnFinal {
				t.Fatalf("Free Think interrupted safe turn: result=%+v err=%v", result, err)
			}
			if tab.thinkCalls != 1 || tab.autoModelCalls != 0 || tab.paidSliderCalls != 0 ||
				tab.attachCalls != 1 || tab.sendCalls != 1 || tab.recoveryCalls == 0 || tab.focusCalls == 0 {
				t.Fatalf("unexpected controls or submission: Think=%d model=%d slider=%d attach=%d send=%d recover=%d focus=%d",
					tab.thinkCalls, tab.autoModelCalls, tab.paidSliderCalls, tab.attachCalls, tab.sendCalls, tab.recoveryCalls, tab.focusCalls)
			}
			wantState := "const desired=false"
			if tc.wantEnabled {
				wantState = "const desired=true"
			}
			if !strings.Contains(tab.thinkExpressions[0], wantState) {
				t.Fatalf("wrong Think intent: want %s in expression", wantState)
			}
			driver.mu.Lock()
			diagnostic := driver.optionalControls
			driver.mu.Unlock()
			if diagnostic.Status != "adjusted" || diagnostic.Reason != "free_think_verified" {
				t.Fatalf("unexpected Free Think status: %+v", diagnostic)
			}
		})
	}
}

func TestFreeThinkOptionalFailuresSoftSkipWithoutUnsafeSubmission(t *testing.T) {
	for _, tc := range []struct {
		name       string
		reason     string
		configure  func(*driverFakeTab)
		wantClicks int
	}{
		{"disabled", "think_disabled", func(tab *driverFakeTab) {
			tab.thinkResult = freeThinkResult{Reason: "disabled"}
		}, 1},
		{"unreadable state", "think_state_unavailable", func(tab *driverFakeTab) {
			tab.thinkResult = freeThinkResult{Reason: "state_unknown"}
		}, 1},
		{"disappeared after rerender", "think_adjustment_unavailable", func(tab *driverFakeTab) {
			tab.thinkErr = errors.New("untrusted DOM evaluation error with token=secret")
		}, 1},
		{"verification failure", "think_adjustment_unavailable", func(tab *driverFakeTab) {
			tab.thinkResult = freeThinkResult{Verified: true, Reason: "nonsense"}
		}, 1},
		{"timeout", "think_adjustment_unavailable", func(tab *driverFakeTab) {
			tab.thinkUntilTimeout = true
		}, 1},
		{"missing", "controls_unavailable", func(tab *driverFakeTab) {
			tab.probe.ThinkControlCount = 0
		}, 0},
		{"ambiguous", "ambiguous_controls", func(tab *driverFakeTab) {
			tab.probe.ThinkControlCount = 2
		}, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tab := freeReadyTab()
			tab.attachText = "Audit the service"
			tc.configure(tab)
			driver := testDriver(t, tab)
			result, err := driver.Start(context.Background(), TurnRequest{Prompt: tab.attachText})
			if err != nil || result.State != TurnFinal {
				t.Fatalf("optional Think failure blocked safe turn: result=%+v err=%v", result, err)
			}
			driver.mu.Lock()
			diagnostic := driver.optionalControls
			driver.mu.Unlock()
			if diagnostic.Status != "skipped" || diagnostic.Reason != tc.reason || tab.thinkCalls != tc.wantClicks ||
				tab.recoveryCalls == 0 || tab.focusCalls == 0 || tab.attachCalls != 1 || tab.sendCalls != 1 {
				t.Fatalf("unsafe failure response: diagnostic=%+v think=%d recover=%d focus=%d attach=%d send=%d",
					diagnostic, tab.thinkCalls, tab.recoveryCalls, tab.focusCalls, tab.attachCalls, tab.sendCalls)
			}
			if strings.Contains(diagnostic.Reason, "secret") || strings.Contains(diagnostic.Reason, "token") {
				t.Fatalf("untrusted page text leaked into diagnostic: %+v", diagnostic)
			}
		})
	}
}

func TestFreeThinkControlNeverBypassesComposerSafety(t *testing.T) {
	tab := freeReadyTab()
	tab.attachText = "task"
	tab.thinkErr = errors.New("missing control")
	tab.focusErr = errors.New("unrelated overlay intercepted input")
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task"})
	if !IsDriverErrorCode(err, ErrorUIContract) || tab.attachCalls != 0 || tab.sendCalls != 0 {
		t.Fatalf("Think optional failure bypassed composer hard gate: err=%v attach=%d send=%d", err, tab.attachCalls, tab.sendCalls)
	}
}

func TestManagedFreeEffortAlwaysRequiresVerifiedThink(t *testing.T) {
	for _, tc := range []struct {
		name    string
		setup   func(*driverFakeTab)
		wantErr bool
	}{
		{"simple task enables Think", func(*driverFakeTab) {}, false},
		{"Think disabled", func(tab *driverFakeTab) { tab.thinkResult = freeThinkResult{Reason: "disabled"} }, true},
		{"Think unavailable", func(tab *driverFakeTab) { tab.probe.ThinkControlCount = 0 }, true},
		{"Think ambiguous", func(tab *driverFakeTab) { tab.probe.ThinkControlCount = 2 }, true},
		{"Think unverified", func(tab *driverFakeTab) { tab.thinkErr = errors.New("unresponsive") }, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tab := freeReadyTab()
			tab.attachText = "What is Go?"
			tc.setup(tab)
			driver := testDriver(t, tab)
			_, err := driver.Start(context.Background(), TurnRequest{Prompt: tab.attachText, RequireNonInstant: true})
			if tc.wantErr {
				if !IsDriverErrorCode(err, ErrorUIContract) || tab.attachCalls != 0 || tab.sendCalls != 0 || tab.recoveryCalls == 0 {
					t.Fatalf("managed subagent submitted without verified Think: %v attach=%d send=%d recover=%d", err, tab.attachCalls, tab.sendCalls, tab.recoveryCalls)
				}
			} else if err != nil || tab.attachCalls != 1 || tab.sendCalls != 1 ||
				len(tab.thinkExpressions) != 1 || !strings.Contains(tab.thinkExpressions[0], "const desired=true") {
				t.Fatalf("verified Think should submit: %v attach=%d send=%d expressions=%v", err, tab.attachCalls, tab.sendCalls, tab.thinkExpressions)
			}
		})
	}
}

func TestFreeThinkNeverOverridesExplicitModelMismatch(t *testing.T) {
	tab := freeReadyTab()
	tab.controlsErr = errors.New("model could not be selected")
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", Model: "GPT-6"})
	if !IsDriverErrorCode(err, ErrorModelMismatch) || tab.thinkCalls != 0 || tab.attachCalls != 0 || tab.sendCalls != 0 {
		t.Fatalf("Free Think ignored explicit model hard gate: err=%v think=%d attach=%d send=%d",
			err, tab.thinkCalls, tab.attachCalls, tab.sendCalls)
	}
}

func TestFreeThinkPreservesFollowUpState(t *testing.T) {
	tab := freeReadyTab()
	tab.attachText = "Audit service"
	driver := testDriver(t, tab)
	if _, err := driver.Start(context.Background(), TurnRequest{Prompt: tab.attachText, RequireNonInstant: true}); err != nil {
		t.Fatal(err)
	}
	final := readySurface()
	final.UserTurns, final.AssistantTurns = 1, 1
	final.LatestAssistantText, final.CompletionActionVisible = "first", true
	submitted := final
	submitted.UserTurns, submitted.AssistantTurns, submitted.Generating = 2, 2, true
	secondFinal := final
	secondFinal.UserTurns, secondFinal.AssistantTurns = 2, 2
	secondFinal.LatestAssistantText = "second"
	tab.setSurfaces(final, final, submitted, secondFinal)
	tab.attachText = "Follow up"
	if _, err := driver.FollowUp(context.Background(), tab.attachText); err != nil {
		t.Fatal(err)
	}
	if tab.thinkCalls != 1 || tab.probeCalls != 1 || tab.attachCalls != 2 || tab.sendCalls != 2 {
		t.Fatalf("follow-up changed Think state: calls=%d probes=%d attaches=%d sends=%d", tab.thinkCalls, tab.probeCalls, tab.attachCalls, tab.sendCalls)
	}
}

func TestTemporaryChatOnboardingWaitsForClearAndNeverDoubleClicks(t *testing.T) {
	for _, tc := range []struct {
		name      string
		polls     int
		stuck     bool
		wantError bool
	}{
		{"click closes immediately", 0, false, false},
		{"slow modal", 3, false, false},
		{"onboarding never clears", 0, true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tab := readyComposerTurnTab()
			tab.onboardingPending = true
			tab.onboardingNeverClears = tc.stuck
			tab.onboardingPendingPolls = tc.polls
			fresh := readySurface()
			generating := fresh
			generating.UserTurns, generating.AssistantTurns, generating.Generating = 1, 1, true
			finished := fresh
			finished.UserTurns, finished.AssistantTurns, finished.CompletionActionVisible = 1, 1, true
			finished.LatestAssistantText = "completed"
			sequence := make([]domSnapshot, 0, 12)
			for i := 0; i < 9; i++ {
				sequence = append(sequence, fresh)
			}
			sequence = append(sequence, generating, finished)
			tab.setSurfaces(sequence...)
			tab.attachText = "task"
			driver := testDriver(t, tab)
			if tc.stuck {
				// Bound the actual onboarding deadline, not the full turn timeout.
				driver.surfaceTimeout = 15 * time.Millisecond
			}
			_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task"})
			if tc.wantError {
				if !IsDriverErrorCode(err, ErrorUIContract) || tab.attachCalls != 0 || tab.sendCalls != 0 {
					t.Fatalf("stuck onboarding allowed a turn: err=%v attach=%d send=%d", err, tab.attachCalls, tab.sendCalls)
				}
			} else if err != nil || tab.attachCalls != 1 || tab.sendCalls != 1 {
				t.Fatalf("recognized onboarding did not recover: err=%v attach=%d send=%d", err, tab.attachCalls, tab.sendCalls)
			}
			if tab.onboardingClickCalls != 1 || tab.onboardingCalls < 1 {
				t.Fatalf("onboarding double-clicked or skipped: clicks=%d calls=%d", tab.onboardingClickCalls, tab.onboardingCalls)
			}
		})
	}
}

func TestTemporaryChatOnboardingErrorsDoNotSend(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.onboardingErr = errors.New("dialog is unrelated or Continue is unavailable")
	tab.setSurfaces(readySurface())
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task"})
	if !IsDriverErrorCode(err, ErrorUIContract) || tab.onboardingClickCalls != 0 || tab.attachCalls != 0 || tab.sendCalls != 0 {
		t.Fatalf("untrusted onboarding error bypassed readiness: err=%v clicks=%d attach=%d send=%d", err, tab.onboardingClickCalls, tab.attachCalls, tab.sendCalls)
	}
}

func TestFreeThinkExpressionRespectsDesktopLimitsAndNoBackendCalls(t *testing.T) {
	for _, script := range []string{
		configureFreeThinkExpression(true),
		configureFreeThinkExpression(false),
		temporaryChatOnboardingExpression(true),
		temporaryChatOnboardingExpression(false),
	} {
		if len(script) >= 32*1024 {
			t.Fatalf("expression exceeds native Desktop limit: %d bytes", len(script))
		}
		for _, forbidden := range []string{"fetch(", "backend-api/", ".submit(", "send.click()", "execCommand(", "localStorage", "sessionStorage", "document.cookie"} {
			if strings.Contains(script, forbidden) {
				t.Fatalf("unsafe DOM expression operation %q", forbidden)
			}
		}
	}
}
