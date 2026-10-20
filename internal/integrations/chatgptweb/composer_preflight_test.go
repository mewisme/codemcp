package chatgptweb

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

func readyComposerTurnTab() *driverFakeTab {
	tab := newDriverFakeTab()
	fresh := readySurface()
	submitted := fresh
	submitted.UserTurns, submitted.AssistantTurns, submitted.Generating = 1, 1, true
	final := fresh
	final.UserTurns, final.AssistantTurns = 1, 1
	final.LatestAssistantText, final.CompletionActionVisible = "completed", true
	tab.setSurfaces(fresh, fresh, submitted, final)
	tab.attachText = "task"
	return tab
}

func TestNativeEscapeClosesExpandedModelPickerBeforeDOMFallback(t *testing.T) {
	tab := newDriverFakeTab()
	tab.modelPopoverOpen = true
	if err := dismissModelPopover(context.Background(), tab); err != nil {
		t.Fatal(err)
	}
	if tab.modelPopoverEscapes != 1 || tab.modelPopoverOpen || tab.recoveryCalls != 1 {
		t.Fatalf("native model picker Escape did not close the view safely: keys=%v escapes=%d open=%t fallback=%d", tab.keyboardKeys, tab.modelPopoverEscapes, tab.modelPopoverOpen, tab.recoveryCalls)
	}
}

func TestNativeEscapeSkipsClosedModelPicker(t *testing.T) {
	tab := newDriverFakeTab()
	if err := dismissModelPopover(context.Background(), tab); err != nil {
		t.Fatal(err)
	}
	if tab.modelPopoverEscapes != 0 || len(tab.keyboardKeys) != 0 || tab.recoveryCalls != 1 {
		t.Fatalf("closed model picker received unexpected keyboard actions: keys=%v fallback=%d", tab.keyboardKeys, tab.recoveryCalls)
	}
}

func TestOptionalControlProbeSoftSkipsWhileSafePromptStillSends(t *testing.T) {
	cases := []struct {
		name       string
		configure  func(*driverFakeTab)
		wantStatus string
		wantReason string
	}{
		{
			name: "selector failure",
			configure: func(tab *driverFakeTab) {
				tab.probeErr = errors.New("private DOM error with credential: must never be logged")
			},
			wantStatus: "skipped", wantReason: "probe_unavailable",
		},
		{
			name: "probe deadline",
			configure: func(tab *driverFakeTab) {
				tab.probeUntilTimeout = true
			},
			wantStatus: "skipped", wantReason: "probe_timeout",
		},
		{
			name: "unknown UI",
			configure: func(tab *driverFakeTab) {
				tab.probe = controlCapabilities{Origin: "https://chatgpt.com", ComposerCount: 1}
			},
			wantStatus: "skipped", wantReason: "controls_unavailable",
		},
		{
			name: "ambiguous picker",
			configure: func(tab *driverFakeTab) {
				tab.probe = controlCapabilities{Origin: "https://chatgpt.com", ComposerCount: 1, ModelControlCount: 2}
			},
			wantStatus: "skipped", wantReason: "ambiguous_controls",
		},
		{
			name: "available picker",
			configure: func(tab *driverFakeTab) {
				tab.probe = controlCapabilities{Origin: "https://chatgpt.com", ComposerCount: 1, ModelControlCount: 1}
			},
			wantStatus: "skipped", wantReason: "slider_unavailable",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tab := readyComposerTurnTab()
			tc.configure(tab)
			driver := testDriver(t, tab)
			result, err := driver.Start(context.Background(), TurnRequest{Prompt: "task"})
			if err != nil || result.State != TurnFinal {
				t.Fatalf("optional preflight prevented safe turn: result=%+v err=%v", result, err)
			}
			if tab.probeCalls != 1 || tab.recoveryCalls < 1 || tab.focusCalls < 1 || tab.attachCalls != 1 || tab.sendCalls != 1 {
				t.Fatalf("unexpected sequence: probe=%d recover=%d focus=%d attach=%d send=%d", tab.probeCalls, tab.recoveryCalls, tab.focusCalls, tab.attachCalls, tab.sendCalls)
			}
			driver.mu.Lock()
			diagnostic := driver.optionalControls
			driver.mu.Unlock()
			if diagnostic.Status != tc.wantStatus || diagnostic.Reason != tc.wantReason {
				t.Fatalf("unexpected sanitized diagnosis: %+v", diagnostic)
			}
			if strings.Contains(diagnostic.Reason, "credential") {
				t.Fatalf("probe error text escaped into diagnostics: %+v", diagnostic)
			}
		})
	}
}

func TestInitialPreflightWaitsForLateModelAndThinkControls(t *testing.T) {
	for _, tc := range []struct {
		name     string
		prepare  func(*driverFakeTab)
		adjusted func(*driverFakeTab) bool
	}{
		{
			name: "paid model picker hydrates after composer",
			prepare: func(tab *driverFakeTab) {
				tab.probe.ModelControlCount = 1
				tab.paidSlider = paidSliderSnapshot{Available: true, Minimum: "0", Maximum: "2", Current: "0"}
			},
			adjusted: func(tab *driverFakeTab) bool { return tab.sliderAdjustmentCalls == 1 },
		},
		{
			name: "standalone Think hydrates after composer",
			prepare: func(tab *driverFakeTab) {
				tab.probe.ThinkControlCount = 1
			},
			adjusted: func(tab *driverFakeTab) bool { return tab.thinkCalls == 1 },
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tab := readyComposerTurnTab()
			tab.probe = controlCapabilities{Origin: "https://chatgpt.com", ComposerCount: 1}
			tab.probeControlAppearsAfter = 3
			tc.prepare(tab)
			driver := testDriver(t, tab)
			driver.controlTimeout = time.Second
			driver.turnTimeout = 2 * time.Second
			result, err := driver.Start(t.Context(), TurnRequest{Prompt: "task"})
			if err != nil || result.State != TurnFinal || tab.probeCalls != 4 || !tc.adjusted(tab) || tab.sendCalls != 1 {
				t.Fatalf("late control was skipped: result=%+v err=%v probes=%d paid=%d think=%d sent=%d",
					result, err, tab.probeCalls, tab.sliderAdjustmentCalls, tab.thinkCalls, tab.sendCalls)
			}
		})
	}
}

func TestMissingControlsWaitIsBoundedAndPromptRemainsSafe(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.probe = controlCapabilities{Origin: "https://chatgpt.com", ComposerCount: 1}
	driver := testDriver(t, tab)
	driver.controlTimeout = 400 * time.Millisecond
	driver.turnTimeout = 2 * time.Second
	started := time.Now()
	result, err := driver.Start(t.Context(), TurnRequest{Prompt: "task"})
	if err != nil || result.State != TurnFinal || tab.probeCalls < 1 || tab.sendCalls != 1 {
		t.Fatalf("missing controls interrupted safe turn: result=%+v err=%v probes=%d sent=%d", result, err, tab.probeCalls, tab.sendCalls)
	}
	if elapsed := time.Since(started); elapsed > 800*time.Millisecond {
		t.Fatalf("optional controls exceeded bounded wait: %s", elapsed)
	}
	driver.mu.Lock()
	defer driver.mu.Unlock()
	if driver.optionalControls.Reason != "controls_unavailable" {
		t.Fatalf("missing controls diagnostic=%+v", driver.optionalControls)
	}
}

func TestManagedEffortDiscoveryFailureNeverTouchesComposer(t *testing.T) {
	for _, tc := range []struct {
		name  string
		setup func(*driverFakeTab)
	}{
		{"no effort control after DOM hydration", func(tab *driverFakeTab) {
			tab.probe = controlCapabilities{Origin: "https://chatgpt.com", ComposerCount: 1}
		}},
		{"selector evaluation failed", func(tab *driverFakeTab) {
			tab.probeErr = errors.New("untrusted DOM details")
		}},
		{"probe deadline exceeded", func(tab *driverFakeTab) { tab.probeUntilTimeout = true }},
		{"ambiguous controls", func(tab *driverFakeTab) {
			tab.probe = controlCapabilities{Origin: "https://chatgpt.com", ComposerCount: 1, ModelControlCount: 2}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tab := readyComposerTurnTab()
			tc.setup(tab)
			driver := testDriver(t, tab)
			driver.controlTimeout = 250 * time.Millisecond
			_, err := driver.Start(t.Context(), TurnRequest{
				Prompt: "Audit the backend", WorkspaceID: "ws_test",
				RequireConnector: true, ConnectorName: testConnectorName,
			})
			if !IsDriverErrorCode(err, ErrorUIContract) {
				t.Fatalf("unverified managed effort did not fail closed: %v", err)
			}
			if tab.attachCalls != 0 || tab.plainAttachCalls != 0 || tab.sendCalls != 0 ||
				len(tab.keyboardKeys) != 0 || len(tab.keyboardText) != 0 || len(tab.connectorMenuSelections) != 0 {
				t.Fatalf("effort preflight leaked connector or prompt input: keys=%v text=%v menu=%d attach=%d plain=%d send=%d",
					tab.keyboardKeys, tab.keyboardText, len(tab.connectorMenuSelections), tab.attachCalls, tab.plainAttachCalls, tab.sendCalls)
			}
		})
	}
}

func TestExplicitModelFailureRemainsStrictAndRecoversPopover(t *testing.T) {
	cases := []struct {
		name      string
		configure func(*driverFakeTab)
	}{
		{name: "model selector failure", configure: func(tab *driverFakeTab) {
			tab.controlsErr = errors.New("model selector drift")
		}},
		{name: "model verification fails", configure: func(tab *driverFakeTab) {
			tab.controls = controlResult{ModelVerified: false}
		}},
		{name: "model deadline", configure: func(tab *driverFakeTab) {
			tab.controlsUntilTimeout = true
		}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tab := readyComposerTurnTab()
			tab.probeErr = errors.New("optional preflight failed")
			tc.configure(tab)
			driver := testDriver(t, tab)
			_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", Model: "GPT-6"})
			if !IsDriverErrorCode(err, ErrorModelMismatch) {
				t.Fatalf("explicit model must fail strictly: %v", err)
			}
			if tab.recoveryCalls < 1 || tab.attachCalls != 0 || tab.sendCalls != 0 {
				t.Fatalf("selection failure was not contained: recover=%d attach=%d send=%d", tab.recoveryCalls, tab.attachCalls, tab.sendCalls)
			}
		})
	}
}

func TestComposerRecoveryRetriesRerenderWithoutDuplicateSubmission(t *testing.T) {
	for _, tc := range []struct {
		name      string
		configure func(*driverFakeTab)
	}{
		{name: "model popover context reset", configure: func(tab *driverFakeTab) { tab.recoveryFailures = 1 }},
		{name: "composer replaced during focus", configure: func(tab *driverFakeTab) { tab.focusFailures = 1 }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tab := readyComposerTurnTab()
			tc.configure(tab)
			driver := testDriver(t, tab)
			result, err := driver.Start(context.Background(), TurnRequest{Prompt: "task"})
			if err != nil || result.State != TurnFinal || tab.recoveryCalls != 2 || tab.attachCalls != 1 || tab.sendCalls != 1 {
				t.Fatalf("bounded rerender recovery failed: %+v err=%v recovery=%d attach=%d send=%d", result, err, tab.recoveryCalls, tab.attachCalls, tab.sendCalls)
			}
		})
	}
}

func TestUnsafeComposerNeverAttachesOrSubmits(t *testing.T) {
	for _, tc := range []struct {
		name      string
		configure func(*driverFakeTab)
	}{
		{name: "stuck popup", configure: func(tab *driverFakeTab) { tab.recoveryErr = errors.New("model picker remains open") }},
		{name: "stolen focus", configure: func(tab *driverFakeTab) { tab.focusErr = errors.New("activeElement is a button") }},
		{name: "permanent rerender", configure: func(tab *driverFakeTab) { tab.focusFailures = 3 }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tab := readyComposerTurnTab()
			tc.configure(tab)
			driver := testDriver(t, tab)
			_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task"})
			if !IsDriverErrorCode(err, ErrorUIContract) {
				t.Fatalf("unsafe focus must fail closed: %v", err)
			}
			if tab.attachCalls != 0 || tab.sendCalls != 0 {
				t.Fatalf("unsafe composer mutated or submitted: attach=%d send=%d", tab.attachCalls, tab.sendCalls)
			}
		})
	}
}

func TestCancelledControlPreparationOnlyAttemptsBoundedCleanup(t *testing.T) {
	tab := newDriverFakeTab()
	driver := testDriver(t, tab)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	start := time.Now()
	err := driver.prepareControlsAndComposer(ctx, TurnRequest{Model: "GPT-6"}, true)
	if !IsDriverErrorCode(err, ErrorCancelled) || tab.recoveryCalls != 1 || tab.focusCalls != 1 || tab.attachCalls != 0 || tab.sendCalls != 0 {
		t.Fatalf("cancelled preparation escaped: err=%v recover=%d focus=%d attach=%d send=%d", err, tab.recoveryCalls, tab.focusCalls, tab.attachCalls, tab.sendCalls)
	}
	if time.Since(start) > 200*time.Millisecond {
		t.Fatalf("cancelled model recovery exceeded short budget: %s", time.Since(start))
	}
}

func TestFollowUpDoesNotRediscoverOptionalControls(t *testing.T) {
	tab := readyComposerTurnTab()
	driver := testDriver(t, tab)
	if _, err := driver.Start(context.Background(), TurnRequest{Prompt: "task"}); err != nil {
		t.Fatal(err)
	}
	final := readySurface()
	final.UserTurns, final.AssistantTurns = 1, 1
	final.LatestAssistantText, final.CompletionActionVisible = "completed", true
	submitted := final
	submitted.UserTurns, submitted.AssistantTurns, submitted.Generating = 2, 2, true
	secondFinal := final
	secondFinal.UserTurns, secondFinal.AssistantTurns = 2, 2
	secondFinal.LatestAssistantText = "second"
	tab.setSurfaces(final, final, submitted, secondFinal)
	tab.attachText = "second task"
	if _, err := driver.FollowUp(context.Background(), "second task"); err != nil {
		t.Fatal(err)
	}
	if tab.probeCalls != 1 || tab.attachCalls != 2 || tab.sendCalls != 2 {
		t.Fatalf("follow-up rediscovered optional controls or lost submission: probe=%d attach=%d send=%d", tab.probeCalls, tab.attachCalls, tab.sendCalls)
	}
}
