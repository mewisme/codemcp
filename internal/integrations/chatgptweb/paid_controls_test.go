package chatgptweb

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

func paidReadyTab() *driverFakeTab {
	tab := readyComposerTurnTab()
	tab.probe = controlCapabilities{Origin: "https://chatgpt.com", ComposerCount: 1, ModelControlCount: 1}
	tab.paidSlider = paidSliderSnapshot{Available: true, Minimum: "0", Maximum: "5", Current: "0", Description: "Instant"}
	return tab
}

func TestManagedEffortMenuGetsFreshBudgetAfterSliderInspectionTimeout(t *testing.T) {
	tab := paidReadyTab()
	tab.paidSliderUntilTimeout = true
	tab.effortMenu = effortMenuSnapshot{Available: true, Count: 3, Selected: 0, RadioCount: 3, ComposerOwned: true}
	driver := testDriver(t, tab)
	driver.controlTimeout = 80 * time.Millisecond
	driver.effortIntent = EffortLow
	driver.configurePaidControls(context.Background(), controlCapabilities{ModelControlCount: 1}, true)
	if tab.paidSliderCalls != 1 || tab.effortMenuInspections != 1 || tab.effortMenuSelections != 1 {
		t.Fatalf("expired slider inspection starved effort menu fallback: slider=%d inspect=%d select=%d",
			tab.paidSliderCalls, tab.effortMenuInspections, tab.effortMenuSelections)
	}
	if !strings.Contains(tab.effortMenuSelectionExpression, "target=1;") {
		t.Fatal("managed subagent did not select a verified non-first effort position")
	}
	if driver.optionalControls.Status != "adjusted" || driver.optionalControls.Reason != "effort_menu_verified" {
		t.Fatalf("fallback did not verify effort: %+v", driver.optionalControls)
	}
}

func TestManagedEffortFailureReportsSafePickerStructure(t *testing.T) {
	tab := paidReadyTab()
	tab.paidSliderErr = errors.New("model picker failed")
	tab.effortMenu = effortMenuSnapshot{ItemCount: 3, ComposerOwned: true}
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{
		Prompt: "Check connector availability", WorkspaceID: "ws_test",
		RequireConnector: true, ConnectorName: testConnectorName,
	})
	if !IsDriverErrorCode(err, ErrorUIContract) {
		t.Fatalf("unverified effort was not rejected: %v", err)
	}
	if driver.optionalControls.Reason != "slider_inspection_popup_state_menu_radio_0_item_3_owned_true" {
		t.Fatalf("missing bounded menu structure: %+v", driver.optionalControls)
	}
	if tab.attachCalls != 0 || tab.sendCalls != 0 {
		t.Fatal("connector task submitted without verified effort")
	}
}

func TestPaidSliderInspectionErrorClassificationIsBounded(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want string
	}{
		{context.DeadlineExceeded, "slider_inspection_timeout"},
		{context.Canceled, "slider_inspection_cancelled"},
		{errors.New("Desktop WebSurface is no longer in the requested lifecycle state"), "slider_inspection_surface_lost"},
		{errors.New("model picker unavailable or ambiguous"), "slider_inspection_popup_state"},
		{errors.New("desktop callback surface.evaluate failed: JavaScript execution failed"), "slider_inspection_evaluate_error"},
		{errors.New("slider DOM changed secret account name"), "slider_inspection_unavailable"},
	} {
		if got := paidSliderInspectionFailureCode(tc.err); got != tc.want {
			t.Fatalf("slider error should be classified without exposing raw text: got %q want %q", got, tc.want)
		}
	}
}

func TestPaidControlsPreserveDefaultModelAndAdjustTaskEffort(t *testing.T) {
	for _, tc := range []struct {
		name, prompt, model string
		effort              EffortIntent
	}{
		{"simple task uses low", "What is Go?", "", EffortLow},
		{"audit uses medium", "Audit the desktop runtime", "", EffortMedium},
		{"migration uses high", "Migrate a distributed architecture", "", EffortHigh},
		{"explicit model wins", "Migrate a distributed architecture", "GPT-6", EffortHigh},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tab := paidReadyTab()
			tab.attachText = tc.prompt
			driver := testDriver(t, tab)
			_, err := driver.Start(context.Background(), TurnRequest{Prompt: tc.prompt, Model: tc.model})
			if err != nil {
				t.Fatalf("paid adjustment interrupted safe turn: %v", err)
			}
			steps := 0
			if tc.effort == EffortMedium {
				steps = 3
			} else if tc.effort == EffortHigh {
				steps = 5
			}
			focuses := steps
			if focuses == 0 {
				focuses = 1
			}
			if tab.paidSliderCalls != 1+steps || tab.sliderAdjustmentCalls != focuses ||
				tab.recoveryCalls < 1 || tab.focusCalls < 1 || tab.attachCalls != 1 || tab.sendCalls != 1 {
				t.Fatalf("bad sequence: inspect=%d adjust=%d recover=%d focus=%d attach=%d send=%d",
					tab.paidSliderCalls, tab.sliderAdjustmentCalls, tab.recoveryCalls, tab.focusCalls, tab.attachCalls, tab.sendCalls)
			}
			if len(tab.keyboardKeys) != steps {
				t.Fatalf("native slider keyboard was not used: %+v", tab.keyboardKeys)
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

func TestManagedAgentRefusesPromptWhenEffortCannotBeVerified(t *testing.T) {
	for _, tc := range []struct {
		name  string
		setup func(*driverFakeTab)
	}{
		{"slider inspection unavailable", func(tab *driverFakeTab) { tab.paidSliderErr = errors.New("slider unavailable") }},
		{"native arrow blocked", func(tab *driverFakeTab) { tab.keyboardErr = errors.New("key blocked") }},
		{"native arrow did not move slider", func(tab *driverFakeTab) { tab.sliderAdjustment.Verified = false }},
		{"slider missing", func(tab *driverFakeTab) { tab.paidSlider.Available = false }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tab := paidReadyTab()
			tc.setup(tab)
			driver := testDriver(t, tab)
			_, err := driver.Start(context.Background(), TurnRequest{Prompt: "Audit the backend", WorkspaceID: "ws_test", RequireConnector: true, ConnectorName: testConnectorName})
			if !IsDriverErrorCode(err, ErrorUIContract) || tab.attachCalls != 0 || tab.plainAttachCalls != 0 || tab.sendCalls != 0 {
				t.Fatalf("unverified managed effort submitted prompt: err=%v attach=%d plain=%d send=%d", err, tab.attachCalls, tab.plainAttachCalls, tab.sendCalls)
			}
		})
	}
}

func TestManagedAgentAvoidsFirstSliderTick(t *testing.T) {
	tab := paidReadyTab()
	driver := testDriver(t, tab)
	driver.effortIntent = EffortLow
	if err := driver.prepareControlsAndComposer(context.Background(), TurnRequest{RequireConnector: true}, true); err != nil {
		t.Fatalf("managed medium effort unavailable: %v", err)
	}
	if tab.paidSlider.Current != "3" || len(tab.keyboardKeys) != 3 {
		t.Fatalf("managed agent used first tick or did not use native keys: slider=%s keys=%v", tab.paidSlider.Current, tab.keyboardKeys)
	}
}

func TestPaidControlSoftFailureDoesNotBypassComposerSafety(t *testing.T) {
	tab := paidReadyTab()
	tab.paidSliderErr = errors.New("selector mismatch")
	tab.recoveryErr = errors.New("modal still intercepts input")
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task"})
	if !IsDriverErrorCode(err, ErrorUIContract) || tab.attachCalls != 0 || tab.sendCalls != 0 {
		t.Fatalf("unsafe composer accepted after soft control failure: %v attach=%d send=%d", err, tab.attachCalls, tab.sendCalls)
	}
}

func TestPaidControlFollowupsDoNotChangeModelOrEffort(t *testing.T) {
	tab := paidReadyTab()
	driver := testDriver(t, tab)
	if _, err := driver.Start(context.Background(), TurnRequest{Prompt: "task"}); err != nil {
		t.Fatal(err)
	}
	firstInspect, firstAdjust := tab.paidSliderCalls, tab.sliderAdjustmentCalls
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
	if tab.paidSliderCalls != firstInspect || tab.sliderAdjustmentCalls != firstAdjust ||
		tab.attachCalls != 2 || tab.sendCalls != 2 {
		t.Fatalf("follow-up reconfigured paid controls: inspect=%d adjust=%d attach=%d send=%d",
			tab.paidSliderCalls, tab.sliderAdjustmentCalls, tab.attachCalls, tab.sendCalls)
	}
}

func TestPaidDOMScriptsFitDesktopTransportAndAvoidDirectAPIs(t *testing.T) {
	ticks, ok := sliderTicks("0", "63", "1")
	if !ok {
		t.Fatal("64-tick slider should be supported")
	}
	for _, expression := range []string{preferChatModeExpression(), inspectPaidSliderExpression(), focusPaidSliderExpression(), adjustPaidSliderExpression(63, ticks)} {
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
