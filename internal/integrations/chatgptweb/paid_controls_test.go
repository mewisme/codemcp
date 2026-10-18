package chatgptweb

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestManagedControlsWaitForDelayedHydration(t *testing.T) {
	tab := paidReadyTab()
	tab.probeUnavailableUntil = 3
	driver := testDriver(t, tab)
	driver.controlTimeout = 750 * time.Millisecond
	capabilities, available := driver.discoverOptionalControls(context.Background(), true)
	if !available || capabilities.ModelControlCount != 1 || tab.probeCalls < 4 {
		t.Fatalf("managed control hydration not retried: available=%t probe=%+v calls=%d", available, capabilities, tab.probeCalls)
	}
}

func TestManagedPaidSliderUsesNativeArrowKeys(t *testing.T) {
	tab := paidReadyTab()
	tab.paidSlider.Maximum = "2"
	tab.attachText = "Migrate distributed architecture"
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: tab.attachText, RequireNonInstant: true})
	if err != nil || tab.paidSlider.Current != "2" || tab.sendCalls != 1 || tab.attachCalls != 1 {
		t.Fatalf("native slider could not verify high effort: err=%v current=%s attach=%d send=%d", err, tab.paidSlider.Current, tab.attachCalls, tab.sendCalls)
	}
	count := 0
	for _, key := range tab.keyboardKeys {
		if key == "ArrowRight" {
			count++
		}
	}
	if count != 2 || tab.sliderAdjustmentCalls != 2 {
		t.Fatalf("high effort did not use two native arrows: %v moves=%d", tab.keyboardKeys, tab.sliderAdjustmentCalls)
	}
}

func paidReadyTab() *driverFakeTab {
	tab := readyComposerTurnTab()
	tab.probe = controlCapabilities{Origin: "https://chatgpt.com", ComposerCount: 1, ModelControlCount: 1}
	tab.paidSlider = paidSliderSnapshot{Available: true, Minimum: "0", Maximum: "5", Current: "0", Description: "Instant"}
	tab.nativeSlider = true
	return tab
}

func TestPaidControlsApplyAutomaticModelAndTaskEffort(t *testing.T) {
	for _, tc := range []struct {
		name, prompt, model string
		effort              EffortIntent
		wantAuto            int
	}{
		{"simple task uses medium", "What is Go?", "", EffortMedium, 1},
		{"audit uses medium", "Audit the desktop runtime", "", EffortMedium, 1},
		{"migration uses high", "Migrate a distributed architecture", "", EffortHigh, 1},
		{"explicit model wins", "Migrate a distributed architecture", "GPT-6", EffortHigh, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tab := paidReadyTab()
			tab.attachText = tc.prompt
			driver := testDriver(t, tab)
			_, err := driver.Start(context.Background(), TurnRequest{Prompt: tc.prompt, Model: tc.model})
			if err != nil {
				t.Fatalf("paid adjustment interrupted safe turn: %v", err)
			}
			if tab.autoModelCalls != tc.wantAuto || tab.paidSliderCalls < 2 || tab.sliderAdjustmentCalls < 1 ||
				tab.recoveryCalls < 1 || tab.focusCalls < 1 || tab.attachCalls != 1 || tab.sendCalls != 1 {
				t.Fatalf("bad sequence: auto=%d inspect=%d adjust=%d recover=%d focus=%d attach=%d send=%d",
					tab.autoModelCalls, tab.paidSliderCalls, tab.sliderAdjustmentCalls, tab.recoveryCalls, tab.focusCalls, tab.attachCalls, tab.sendCalls)
			}
			if (tc.model != "" && tab.chatModeCalls != 1) || (tc.model == "" && tab.chatModeCalls != 0) {
				t.Fatalf("unexpected Chat mode preference call count: %d", tab.chatModeCalls)
			}
			driver.mu.Lock()
			intent, diagnostic := driver.effortIntent, driver.optionalControls
			driver.mu.Unlock()
			if intent != tc.effort || diagnostic.Status != "adjusted" || diagnostic.Reason != "paid_controls_verified" {
				t.Fatalf("intent=%s diag=%+v", intent, diagnostic)
			}
		})
	}
}

func TestPaidControlFailuresSoftSkipWithoutUnsafeSubmission(t *testing.T) {
	for _, tc := range []struct {
		name, reason string
		setup        func(*driverFakeTab)
	}{
		{"model UI drift", "auto_model_unavailable", func(tab *driverFakeTab) { tab.autoModelErr = errors.New("untrusted page said token=secret") }},
		{"no model row", "no_selectable_model", func(tab *driverFakeTab) { tab.autoModel.Selected = false }},
		{"slider UI drift", "slider_inspection_unavailable", func(tab *driverFakeTab) { tab.paidSliderErr = errors.New("slider DOM changed") }},
		{"no slider", "slider_unavailable", func(tab *driverFakeTab) { tab.paidSlider.Available = false }},
		{"invalid slider ticks", "slider_bounds_unsupported", func(tab *driverFakeTab) { tab.paidSlider.Maximum = "invalid" }},
		{"slider ignored keys", "slider_adjustment_unavailable", func(tab *driverFakeTab) { tab.sliderAdjustmentErr = errors.New("keyboard blocked") }},
		{"slider did not verify", "slider_adjustment_unavailable", func(tab *driverFakeTab) { tab.sliderAdjustment.Verified = false }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tab := paidReadyTab()
			tab.attachText = "Audit the service"
			tc.setup(tab)
			driver := testDriver(t, tab)
			_, err := driver.Start(context.Background(), TurnRequest{Prompt: tab.attachText})
			if err != nil {
				t.Fatalf("optional paid controls blocked safe turn: %v", err)
			}
			driver.mu.Lock()
			diagnostic := driver.optionalControls
			driver.mu.Unlock()
			if diagnostic.Status != "skipped" || diagnostic.Reason != tc.reason ||
				tab.recoveryCalls == 0 || tab.focusCalls == 0 || tab.attachCalls != 1 || tab.sendCalls != 1 {
				t.Fatalf("incorrect optional failure recovery: %+v recover=%d focus=%d attach=%d send=%d",
					diagnostic, tab.recoveryCalls, tab.focusCalls, tab.attachCalls, tab.sendCalls)
			}
			if strings.Contains(diagnostic.Reason, "secret") || strings.Contains(diagnostic.Reason, "token") {
				t.Fatal("page error details leaked into diagnostics")
			}
		})
	}
}

func TestPaidControlSoftFailureDoesNotBypassComposerSafety(t *testing.T) {
	tab := paidReadyTab()
	tab.autoModelErr = errors.New("selector mismatch")
	tab.recoveryErr = errors.New("modal still intercepts input")
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task"})
	if !IsDriverErrorCode(err, ErrorUIContract) || tab.attachCalls != 0 || tab.sendCalls != 0 {
		t.Fatalf("unsafe composer accepted after soft control failure: %v attach=%d send=%d", err, tab.attachCalls, tab.sendCalls)
	}
}

func TestManagedAgentRequiresVerifiedMediumOrHigh(t *testing.T) {
	for _, tc := range []struct {
		name  string
		setup func(*driverFakeTab)
		ok    bool
	}{
		{"paid slider verified", func(*driverFakeTab) {}, true},
		{"paid slider unavailable", func(tab *driverFakeTab) { tab.paidSlider.Available = false }, false},
		{"paid slider changed", func(tab *driverFakeTab) { tab.sliderAdjustmentErr = errors.New("slider replaced") }, false},
		{"paid menu verified", func(tab *driverFakeTab) { tab.paidSlider.Available = false; tab.effortMenuAvailable = true }, true},
		{"paid menu unverified", func(tab *driverFakeTab) {
			tab.paidSlider.Available = false
			tab.effortMenuSelectionErr = errors.New("menu changed")
		}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tab := paidReadyTab()
			tab.attachText = "Audit the runtime"
			tc.setup(tab)
			driver := testDriver(t, tab)
			_, err := driver.Start(context.Background(), TurnRequest{Prompt: tab.attachText, RequireNonInstant: true})
			if tc.ok {
				if err != nil || tab.attachCalls != 1 || tab.sendCalls != 1 {
					t.Fatalf("verified effort rejected: err=%v attach=%d send=%d", err, tab.attachCalls, tab.sendCalls)
				}
			} else if !IsDriverErrorCode(err, ErrorUIContract) || tab.attachCalls != 0 || tab.sendCalls != 0 {
				t.Fatalf("unverified effort submitted: err=%v attach=%d send=%d", err, tab.attachCalls, tab.sendCalls)
			}
		})
	}
	free := freeReadyTab()
	free.attachText = "What is Go?"
	driver := testDriver(t, free)
	if _, err := driver.Start(context.Background(), TurnRequest{Prompt: free.attachText, RequireNonInstant: true}); err != nil || free.thinkCalls != 1 || free.attachCalls != 1 {
		t.Fatalf("Free managed agent did not enable Think: %v %+v", err, free)
	}
}

func TestPaidControlFollowupsDoNotChangeModelOrEffort(t *testing.T) {
	tab := paidReadyTab()
	driver := testDriver(t, tab)
	if _, err := driver.Start(context.Background(), TurnRequest{Prompt: "task"}); err != nil {
		t.Fatal(err)
	}
	firstAuto, firstInspect, firstAdjust := tab.autoModelCalls, tab.paidSliderCalls, tab.sliderAdjustmentCalls
	final := readySurface()
	final.UserTurns, final.AssistantTurns = 1, 1
	final.LatestAssistantText, final.CompletionActionVisible = "completed", true
	submitted := final
	submitted.UserTurns, submitted.AssistantTurns, submitted.Generating = 2, 2, true
	secondFinal := final
	secondFinal.UserTurns, secondFinal.AssistantTurns = 2, 2
	secondFinal.LatestAssistantText = "second"
	tab.setSurfaces(final, final, submitted, secondFinal)
	tab.attachText = "Follow up"
	if _, err := driver.FollowUp(context.Background(), "Follow up"); err != nil {
		t.Fatal(err)
	}
	if tab.autoModelCalls != firstAuto || tab.paidSliderCalls != firstInspect || tab.sliderAdjustmentCalls != firstAdjust ||
		tab.attachCalls != 2 || tab.sendCalls != 2 {
		t.Fatalf("follow-up reconfigured paid controls: auto=%d inspect=%d adjust=%d attach=%d send=%d",
			tab.autoModelCalls, tab.paidSliderCalls, tab.sliderAdjustmentCalls, tab.attachCalls, tab.sendCalls)
	}
}

func TestPaidDOMScriptsFitDesktopTransportAndAvoidDirectAPIs(t *testing.T) {
	ticks, ok := sliderTicks("0", "63", "1")
	if !ok {
		t.Fatal("64-tick slider should be supported")
	}
	for _, expression := range []string{autoModelSelectionExpression(), preferChatModeExpression(), inspectPaidSliderExpression(), adjustPaidSliderExpression(63, ticks)} {
		if len(expression) >= 32*1024 {
			t.Fatalf("Desktop WebSurface Evaluate expression exceeds 32 KiB: %d", len(expression))
		}
		for _, forbidden := range []string{"fetch(", "backend-api/", ".submit(", "send.click()", "execCommand(", "localStorage", "sessionStorage", "document.cookie"} {
			if strings.Contains(expression, forbidden) {
				t.Fatalf("paid DOM control includes forbidden operation: %q", forbidden)
			}
		}
	}
}
