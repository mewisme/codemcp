package chatgptweb

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/integrations/browser"
)

type driverFakeTab struct {
	mu sync.Mutex

	done chan struct{}
	err  error

	navigations []string
	closed      bool
	stopCalls   int
	attachCalls int
	sendCalls   int

	surfaces               []domSnapshot
	surfaceAt              int
	surfaceErrorsRemaining int
	controls               controlResult
	controlsErr            error
	controlsUntilTimeout   bool
	probe                  controlCapabilities
	probeErr               error
	probeUntilTimeout      bool
	probeCalls             int
	thinkCalls             int
	thinkErr               error
	thinkUntilTimeout      bool
	thinkResult            freeThinkResult
	thinkExpressions       []string
	onboardingCalls        int
	onboardingClickCalls   int
	onboardingErr          error
	onboardingPending      bool
	onboardingNeverClears  bool
	onboardingPendingPolls int
	onboardingClicked      bool
	autoModelCalls         int
	chatModeCalls          int
	chatModeErr            error
	autoModelErr           error
	autoModel              autoModelSelectionResult
	paidSliderCalls        int
	paidSliderErr          error
	paidSlider             paidSliderSnapshot
	sliderAdjustmentCalls  int
	sliderAdjustmentErr    error
	sliderAdjustment       sliderAdjustmentResult
	recoveryCalls          int
	recoveryErr            error
	recoveryFailures       int
	focusCalls             int
	focusErr               error
	focusFailures          int
	attachText             string
	attachConnectorCount   int
	attachErr              error
	send                   sendResult
	sendErr                error
}

func newDriverFakeTab() *driverFakeTab {
	return &driverFakeTab{
		done:             make(chan struct{}),
		controls:         controlResult{ModelVerified: true},
		send:             sendResult{Activated: true},
		autoModel:        autoModelSelectionResult{Selected: true},
		sliderAdjustment: sliderAdjustmentResult{Verified: true},
		thinkResult:      freeThinkResult{Verified: true, Reason: "verified"},
	}
}

func (tab *driverFakeTab) ID() string { return "driver-tab" }

func (tab *driverFakeTab) Navigate(_ context.Context, url string) error {
	tab.mu.Lock()
	defer tab.mu.Unlock()
	tab.navigations = append(tab.navigations, url)
	return nil
}

func (tab *driverFakeTab) Evaluate(ctx context.Context, expression string, result any) error {
	tab.mu.Lock()
	defer tab.mu.Unlock()
	switch {
	case strings.Contains(expression, "/*codemcp:onboarding*/"):
		tab.onboardingCalls++
		if tab.onboardingErr != nil {
			return tab.onboardingErr
		}
		value, ok := result.(*onboardingResult)
		if !ok {
			return errors.New("onboarding result type mismatch")
		}
		if tab.onboardingPending {
			if strings.Contains(expression, "if(!true)") {
				tab.onboardingClickCalls++
				tab.onboardingClicked = true
				pending := tab.onboardingNeverClears || tab.onboardingPendingPolls > 0
				*value = onboardingResult{Pending: pending, Clicked: true}
				if !pending {
					tab.onboardingPending = false
				}
				return nil
			}
			if tab.onboardingClicked && !tab.onboardingNeverClears {
				if tab.onboardingPendingPolls > 0 {
					tab.onboardingPendingPolls--
				} else {
					tab.onboardingPending = false
					*value = onboardingResult{}
					return nil
				}
			}
			*value = onboardingResult{Pending: true}
			return nil
		}
		*value = onboardingResult{}
		return nil
	case strings.Contains(expression, "/*codemcp:free-think*/"):
		tab.thinkCalls++
		tab.thinkExpressions = append(tab.thinkExpressions, expression)
		if tab.thinkUntilTimeout {
			<-ctx.Done()
			return ctx.Err()
		}
		if tab.thinkErr != nil {
			return tab.thinkErr
		}
		value, ok := result.(*freeThinkResult)
		if !ok {
			return errors.New("Think result type mismatch")
		}
		*value = tab.thinkResult
		return nil
	case strings.Contains(expression, "/*codemcp:surface*/"):
		if tab.surfaceErrorsRemaining > 0 {
			tab.surfaceErrorsRemaining--
			return errors.New("navigation replaced the JavaScript execution context")
		}
		value, ok := result.(*domSnapshot)
		if !ok {
			return errors.New("surface result type mismatch")
		}
		if len(tab.surfaces) == 0 {
			return errors.New("no surface fixture")
		}
		index := tab.surfaceAt
		if index >= len(tab.surfaces) {
			index = len(tab.surfaces) - 1
		} else {
			tab.surfaceAt++
		}
		*value = tab.surfaces[index]
		return nil
	case strings.Contains(expression, "/*codemcp:controls*/"):
		if tab.controlsUntilTimeout {
			<-ctx.Done()
			return ctx.Err()
		}
		if tab.controlsErr != nil {
			return tab.controlsErr
		}
		value, ok := result.(*controlResult)
		if !ok {
			return errors.New("controls result type mismatch")
		}
		*value = tab.controls
		return nil
	case strings.Contains(expression, "/*codemcp:control-probe*/"):
		tab.probeCalls++
		if tab.probeUntilTimeout {
			<-ctx.Done()
			return ctx.Err()
		}
		if tab.probeErr != nil {
			return tab.probeErr
		}
		value, ok := result.(*controlCapabilities)
		if !ok {
			return errors.New("control probe result type mismatch")
		}
		*value = tab.probe
		return nil
	case strings.Contains(expression, "/*codemcp:auto-model*/"):
		tab.autoModelCalls++
		if tab.autoModelErr != nil {
			return tab.autoModelErr
		}
		value, ok := result.(*autoModelSelectionResult)
		if !ok {
			return errors.New("auto model result type mismatch")
		}
		*value = tab.autoModel
		return nil
	case strings.Contains(expression, "/*codemcp:prefer-chat-mode*/"):
		tab.chatModeCalls++
		if tab.chatModeErr != nil {
			return tab.chatModeErr
		}
		value, ok := result.(*struct {
			Verified bool `json:"verified"`
		})
		if !ok {
			return errors.New("Chat mode result type mismatch")
		}
		value.Verified = true
		return nil
	case strings.Contains(expression, "/*codemcp:paid-slider-inspect*/"):
		tab.paidSliderCalls++
		if tab.paidSliderErr != nil {
			return tab.paidSliderErr
		}
		value, ok := result.(*paidSliderSnapshot)
		if !ok {
			return errors.New("paid slider inspection result type mismatch")
		}
		*value = tab.paidSlider
		return nil
	case strings.Contains(expression, "/*codemcp:paid-slider-set*/"):
		tab.sliderAdjustmentCalls++
		if tab.sliderAdjustmentErr != nil {
			return tab.sliderAdjustmentErr
		}
		value, ok := result.(*sliderAdjustmentResult)
		if !ok {
			return errors.New("paid slider adjustment result type mismatch")
		}
		*value = tab.sliderAdjustment
		return nil
	case strings.Contains(expression, "/*codemcp:popover-recovery*/"):
		tab.recoveryCalls++
		if tab.recoveryFailures > 0 {
			tab.recoveryFailures--
			return errors.New("page replaced the JavaScript evaluation context")
		}
		if tab.recoveryErr != nil {
			return tab.recoveryErr
		}
		value, ok := result.(*popoverRecoveryResult)
		if !ok {
			return errors.New("popover recovery result type mismatch")
		}
		*value = popoverRecoveryResult{Closed: true}
		return nil
	case strings.Contains(expression, "/*codemcp:composer-focus*/"):
		tab.focusCalls++
		if tab.focusFailures > 0 {
			tab.focusFailures--
			return errors.New("composer changed during focus")
		}
		if tab.focusErr != nil {
			return tab.focusErr
		}
		value, ok := result.(*composerFocusResult)
		if !ok {
			return errors.New("composer focus result type mismatch")
		}
		*value = composerFocusResult{Focused: true}
		return nil
	case strings.Contains(expression, "/*codemcp:attach*/"):
		tab.attachCalls++
		if tab.attachErr != nil {
			return tab.attachErr
		}
		value, ok := result.(*promptAttachResult)
		if !ok {
			return errors.New("attach result type mismatch")
		}
		*value = promptAttachResult{Text: tab.attachText, ConnectorCount: tab.attachConnectorCount}
		return nil
	case strings.Contains(expression, "/*codemcp:send*/"):
		tab.sendCalls++
		if tab.sendErr != nil {
			return tab.sendErr
		}
		value, ok := result.(*sendResult)
		if !ok {
			return errors.New("send result type mismatch")
		}
		*value = tab.send
		return nil
	case strings.Contains(expression, "/*codemcp:stop*/"):
		tab.stopCalls++
		if value, ok := result.(*stopResult); ok {
			*value = stopResult{Stopped: true}
		}
		return nil
	default:
		return errors.New("unexpected browser expression")
	}
}

func (tab *driverFakeTab) Done() <-chan struct{} { return tab.done }

func (tab *driverFakeTab) Err() error {
	tab.mu.Lock()
	defer tab.mu.Unlock()
	return tab.err
}

func (tab *driverFakeTab) Close(context.Context) error {
	tab.mu.Lock()
	tab.closed = true
	tab.mu.Unlock()
	return nil
}

func (tab *driverFakeTab) setSurfaces(values ...domSnapshot) {
	tab.mu.Lock()
	tab.surfaces = append([]domSnapshot(nil), values...)
	tab.surfaceAt = 0
	tab.mu.Unlock()
}

func readySurface() domSnapshot {
	return domSnapshot{
		Origin: "https://chatgpt.com", Path: "/", TemporaryChat: true,
		ComposerCount: 1, SendVisible: true, SendEnabled: true,
	}
}

func testDriver(t *testing.T, tab *driverFakeTab) *Driver {
	t.Helper()
	driver, err := NewDriver(tab, DriverOptions{
		AuthProbe:              driverAuthProbeReady{},
		SurfaceTimeout:         20 * time.Millisecond,
		ControlTimeout:         20 * time.Millisecond,
		SubmitTimeout:          20 * time.Millisecond,
		TurnTimeout:            250 * time.Millisecond,
		CompletionProofTimeout: 5 * time.Millisecond,
		StableFinalFor:         2 * time.Millisecond,
		PollInterval:           time.Millisecond,
		CloseTimeout:           20 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	return driver
}

type driverAuthProbeReady struct{}

func (driverAuthProbeReady) Probe(context.Context, browser.BrowserTab) (AuthEvidence, error) {
	return AuthEvidence{OriginOK: true, TemporaryChat: true, Authenticated: true, Composer: true}, nil
}

func TestDriverStartUsesFreshTemporaryChatAndStableFinal(t *testing.T) {
	tab := newDriverFakeTab()
	fresh := readySurface()
	submitted := fresh
	submitted.UserTurns = 1
	submitted.AssistantTurns = 1
	submitted.Generating = true
	tool := submitted
	tool.ToolActive = true
	tool.LatestAssistantText = "Working"
	final := fresh
	final.UserTurns = 1
	final.AssistantTurns = 1
	final.LatestAssistantText = "Final answer"
	final.CompletionActionVisible = true
	tab.setSurfaces(fresh, fresh, submitted, tool, final)
	tab.attachText = "bootstrap\n\ntask"
	tab.attachConnectorCount = 1

	driver := testDriver(t, tab)
	var liveness []TurnLiveness
	driver.SetLivenessObserver(func(sample TurnLiveness) {
		liveness = append(liveness, sample)
	})
	result, err := driver.Start(context.Background(), TurnRequest{
		Bootstrap: "bootstrap", Prompt: "task", WorkspaceID: "ws_test", Model: "GPT-5.6 Sol",
		ConnectorName: "CodeMCP", RequireConnector: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.State != TurnFinal || result.Text != "Final answer" || !result.ToolObserved {
		t.Fatalf("result=%#v", result)
	}
	if result.Model != "GPT-5.6 Sol" || result.Connector != "CodeMCP" {
		t.Fatalf("selection projection=%#v", result)
	}
	if len(tab.navigations) != 1 || tab.navigations[0] != TemporaryChatURL {
		t.Fatalf("navigations=%v", tab.navigations)
	}
	driver.mu.Lock()
	retained := driver.request
	driver.mu.Unlock()
	if retained.Bootstrap != "" || retained.Prompt != "" {
		t.Fatalf("driver retained private initial prompt material: %#v", retained)
	}
	busy, progressed, idle := false, false, false
	for _, sample := range liveness {
		busy = busy || sample.Busy
		progressed = progressed || sample.Progressed
		idle = idle || !sample.Busy
	}
	if !busy || !progressed || !idle {
		t.Fatalf("driver did not report live DOM activity and completion: %#v", liveness)
	}
}

func TestDriverWaitsForDesktopAboutBlankBeforeAttachingPrompt(t *testing.T) {
	tab := newDriverFakeTab()
	blank := domSnapshot{Origin: "null", Path: "blank"}
	fresh := readySurface()
	submitted := fresh
	submitted.UserTurns, submitted.AssistantTurns, submitted.Generating = 1, 1, true
	final := fresh
	final.UserTurns, final.AssistantTurns = 1, 1
	final.LatestAssistantText, final.CompletionActionVisible = "completed", true
	tab.setSurfaces(blank, blank, fresh, fresh, submitted, final, final)
	tab.attachText = "task"
	driver := testDriver(t, tab)
	result, err := driver.Start(context.Background(), TurnRequest{Prompt: "task"})
	if err != nil {
		t.Fatal(err)
	}
	if result.Text != "completed" || tab.attachCalls != 1 || tab.sendCalls != 1 {
		t.Fatalf("Desktop navigation result=%#v, attach=%d send=%d", result, tab.attachCalls, tab.sendCalls)
	}
}

func TestDriverWaitsForTransientDesktopEvaluationFailure(t *testing.T) {
	tab := newDriverFakeTab()
	tab.surfaceErrorsRemaining = 2
	fresh := readySurface()
	submitted := fresh
	submitted.UserTurns, submitted.AssistantTurns, submitted.Generating = 1, 1, true
	final := fresh
	final.UserTurns, final.AssistantTurns = 1, 1
	final.LatestAssistantText, final.CompletionActionVisible = "completed", true
	tab.setSurfaces(fresh, fresh, submitted, final, final)
	tab.attachText = "task"
	driver := testDriver(t, tab)
	if _, err := driver.Start(context.Background(), TurnRequest{Prompt: "task"}); err != nil {
		t.Fatal(err)
	}
	if tab.sendCalls != 1 {
		t.Fatalf("expected one submission after navigation settled, got %d", tab.sendCalls)
	}
}

func TestDriverDoesNotSubmitWhileDesktopRemainsOnAboutBlank(t *testing.T) {
	tab := newDriverFakeTab()
	tab.setSurfaces(domSnapshot{Origin: "null", Path: "blank"})
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "do not send"})
	if !IsDriverErrorCode(err, ErrorUIContract) || !strings.Contains(err.Error(), "navigation never reached") {
		t.Fatalf("stalled navigation error=%v", err)
	}
	if tab.attachCalls != 0 || tab.sendCalls != 0 {
		t.Fatalf("prompt sent outside ChatGPT: attach=%d send=%d", tab.attachCalls, tab.sendCalls)
	}
}

func TestDriverRejectsExplicitRedirectAfterDesktopAboutBlank(t *testing.T) {
	tab := newDriverFakeTab()
	redirect := readySurface()
	redirect.Origin, redirect.TemporaryChat = "https://auth.openai.com", false
	tab.setSurfaces(domSnapshot{Origin: "null", Path: "blank"}, redirect)
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task"})
	if !IsDriverErrorCode(err, ErrorAuthentication) || tab.attachCalls != 0 || tab.sendCalls != 0 {
		t.Fatalf("redirect error=%v attach=%d send=%d", err, tab.attachCalls, tab.sendCalls)
	}
}

func TestDriverFollowUpReusesSameTabAndConversation(t *testing.T) {
	tab := newDriverFakeTab()
	fresh := readySurface()
	submitted := fresh
	submitted.UserTurns, submitted.AssistantTurns, submitted.Generating = 1, 1, true
	final := fresh
	final.UserTurns, final.AssistantTurns = 1, 1
	final.LatestAssistantText, final.CompletionActionVisible = "first", true
	tab.setSurfaces(fresh, fresh, submitted, final)
	tab.attachText, tab.attachConnectorCount = "first task", 1
	driver := testDriver(t, tab)
	if _, err := driver.Start(context.Background(), TurnRequest{Prompt: "first task", WorkspaceID: "ws_test", ConnectorName: "CodeMCP", RequireConnector: true}); err != nil {
		t.Fatal(err)
	}

	retained := final
	baseline := final
	secondSubmitted := final
	secondSubmitted.UserTurns, secondSubmitted.AssistantTurns, secondSubmitted.Generating = 2, 2, true
	secondFinal := fresh
	secondFinal.UserTurns, secondFinal.AssistantTurns = 2, 2
	secondFinal.LatestAssistantText, secondFinal.CompletionActionVisible = "second", true
	tab.setSurfaces(retained, baseline, secondSubmitted, secondFinal)
	tab.attachText = "follow up"
	result, err := driver.FollowUp(context.Background(), "follow up")
	if err != nil {
		t.Fatal(err)
	}
	if result.Text != "second" {
		t.Fatalf("result=%#v", result)
	}
	if len(tab.navigations) != 1 {
		t.Fatalf("follow-up navigated away from retained conversation: %v", tab.navigations)
	}
}

func TestDriverFailsClosedOnExplicitModelMismatch(t *testing.T) {
	tab := newDriverFakeTab()
	tab.setSurfaces(readySurface(), readySurface())
	tab.controlsErr = errors.New("requested model row unavailable or ambiguous")
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", Model: "GPT-unknown"})
	if !IsDriverErrorCode(err, ErrorModelMismatch) {
		t.Fatalf("error=%v", err)
	}
}

func TestDriverFailsClosedOnConnectorMismatch(t *testing.T) {
	tab := newDriverFakeTab()
	tab.setSurfaces(readySurface(), readySurface())
	tab.attachText = "task"
	tab.attachConnectorCount = 0
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", WorkspaceID: "ws_test", ConnectorName: "CodeMCP", RequireConnector: true})
	if !IsDriverErrorCode(err, ErrorConnectorMismatch) {
		t.Fatalf("error=%v", err)
	}
}

func TestDriverRequiresWorkspaceIDForManagedConnectorContext(t *testing.T) {
	tab := newDriverFakeTab()
	tab.setSurfaces(readySurface(), readySurface())
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", ConnectorName: "WSL", RequireConnector: true})
	if !IsDriverErrorCode(err, ErrorConnectorMismatch) || !strings.Contains(err.Error(), "workspace ID") {
		t.Fatalf("error=%v", err)
	}
	if len(tab.navigations) != 0 {
		t.Fatalf("missing workspace route navigated browser: %v", tab.navigations)
	}
}

func TestDriverDoesNotFailOnChatGPTComposerReformatting(t *testing.T) {
	tab := newDriverFakeTab()
	fresh := readySurface()
	submitted := fresh
	submitted.UserTurns, submitted.AssistantTurns, submitted.Generating = 1, 1, true
	final := fresh
	final.UserTurns, final.AssistantTurns = 1, 1
	final.LatestAssistantText, final.CompletionActionVisible = "done", true
	tab.setSurfaces(fresh, fresh, submitted, final)
	tab.attachText = "bootstrap  \n\n with layout\n\n task   with different formatting"
	tab.attachConnectorCount = 1
	driver := testDriver(t, tab)
	result, err := driver.Start(context.Background(), TurnRequest{
		Bootstrap: "bootstrap\nwith\nlayout", Prompt: "task with different formatting",
		WorkspaceID: "ws_test", ConnectorName: "WSL", RequireConnector: true,
	})
	if err != nil {
		t.Fatalf("composer formatting difference must not fail the turn: %v", err)
	}
	if result.Text != "done" {
		t.Fatalf("result=%#v", result)
	}
}

func TestDriverRejectsComposerContentMutation(t *testing.T) {
	tab := newDriverFakeTab()
	tab.setSurfaces(readySurface(), readySurface())
	tab.attachText = "task with CHANGED content"
	tab.attachConnectorCount = 1
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{
		Prompt: "task with original content", WorkspaceID: "ws_test", ConnectorName: "WSL", RequireConnector: true,
	})
	if !IsDriverErrorCode(err, ErrorUIContract) || !strings.Contains(err.Error(), "prompt body changed") {
		t.Fatalf("error=%v", err)
	}
}

func TestDriverStillRejectsMissingPromptBody(t *testing.T) {
	tab := newDriverFakeTab()
	tab.setSurfaces(readySurface(), readySurface())
	tab.attachText = "   "
	tab.attachConnectorCount = 1
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", WorkspaceID: "ws_test", ConnectorName: "WSL", RequireConnector: true})
	if !IsDriverErrorCode(err, ErrorUIContract) || !strings.Contains(err.Error(), "prompt body") {
		t.Fatalf("error=%v", err)
	}
}

func TestDriverFailsClosedOnRateLimitAndUIDrift(t *testing.T) {
	t.Run("rate limit", func(t *testing.T) {
		tab := newDriverFakeTab()
		surface := readySurface()
		surface.RateLimited = true
		tab.setSurfaces(surface)
		driver := testDriver(t, tab)
		_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task"})
		if !IsDriverErrorCode(err, ErrorRateLimited) {
			t.Fatalf("error=%v", err)
		}
	})
	t.Run("ambiguous composer", func(t *testing.T) {
		tab := newDriverFakeTab()
		fresh := readySurface()
		drift := fresh
		drift.ComposerCount = 2
		tab.setSurfaces(fresh, drift)
		driver := testDriver(t, tab)
		_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task"})
		if !IsDriverErrorCode(err, ErrorUIContract) {
			t.Fatalf("error=%v", err)
		}
	})
}

func TestDriverRejectsUnprovenFinalCompletion(t *testing.T) {
	tab := newDriverFakeTab()
	fresh := readySurface()
	submitted := fresh
	submitted.UserTurns, submitted.AssistantTurns, submitted.Generating = 1, 1, true
	unproven := fresh
	unproven.UserTurns, unproven.AssistantTurns = 1, 1
	unproven.LatestAssistantText = "looks done"
	tab.setSurfaces(fresh, fresh, submitted, unproven)
	tab.attachText = "task"
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task"})
	if !IsDriverErrorCode(err, ErrorCompletionAmbiguous) {
		t.Fatalf("error=%v", err)
	}
}

func TestDriverDoesNotFinalizeWhileToolRemainsActive(t *testing.T) {
	tab := newDriverFakeTab()
	fresh := readySurface()
	submitted := fresh
	submitted.UserTurns, submitted.AssistantTurns, submitted.Generating = 1, 1, true
	tool := fresh
	tool.UserTurns, tool.AssistantTurns = 1, 1
	tool.LatestAssistantText = "intermediate tool text"
	tool.ToolActive = true
	tool.CompletionActionVisible = true
	final := fresh
	final.UserTurns, final.AssistantTurns = 1, 1
	final.LatestAssistantText = "actual final"
	final.CompletionActionVisible = true
	tab.setSurfaces(fresh, fresh, submitted, tool, tool, tool, final, final, final)
	tab.attachText = "task"
	driver := testDriver(t, tab)
	result, err := driver.Start(context.Background(), TurnRequest{Prompt: "task"})
	if err != nil {
		t.Fatal(err)
	}
	if result.Text != "actual final" || !result.ToolObserved {
		t.Fatalf("result=%#v", result)
	}
}

func TestDriverDetectsAuthenticationRedirect(t *testing.T) {
	tab := newDriverFakeTab()
	redirect := readySurface()
	redirect.Origin = "https://auth.openai.com"
	redirect.TemporaryChat = false
	tab.setSurfaces(redirect)
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task"})
	if !IsDriverErrorCode(err, ErrorAuthentication) {
		t.Fatalf("error=%v", err)
	}
}

func TestDriverRejectsNonFreshTemporaryChat(t *testing.T) {
	tab := newDriverFakeTab()
	surface := readySurface()
	surface.UserTurns = 1
	surface.AssistantTurns = 1
	tab.setSurfaces(surface)
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task"})
	if !IsDriverErrorCode(err, ErrorUIContract) || !strings.Contains(err.Error(), "fresh Temporary Chat") {
		t.Fatalf("error=%v", err)
	}
}

func TestDriverCancelStopsAndClosesTab(t *testing.T) {
	tab := newDriverFakeTab()
	driver := testDriver(t, tab)
	driver.setState(TurnGenerating)
	if err := driver.Cancel(context.Background()); err != nil {
		t.Fatal(err)
	}
	if driver.State() != TurnCancelled || tab.stopCalls != 1 || !tab.closed {
		t.Fatalf("state=%s stopCalls=%d closed=%t", driver.State(), tab.stopCalls, tab.closed)
	}
}

func TestDriverPromptBoundAppliesBeforeBrowserNavigation(t *testing.T) {
	tab := newDriverFakeTab()
	driver, err := NewDriver(tab, DriverOptions{AuthProbe: driverAuthProbeReady{}, MaxPromptBytes: 5})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := driver.Start(context.Background(), TurnRequest{Prompt: "123456"}); err == nil {
		t.Fatal("oversized prompt was accepted")
	}
	if len(tab.navigations) != 0 {
		t.Fatalf("oversized prompt navigated browser: %v", tab.navigations)
	}
}

func TestDriverFollowUpPromptBoundIncludesConnectorRoute(t *testing.T) {
	tab := newDriverFakeTab()
	driver, err := NewDriver(tab, DriverOptions{AuthProbe: driverAuthProbeReady{}, MaxPromptBytes: 34})
	if err != nil {
		t.Fatal(err)
	}
	driver.started = true
	driver.state = TurnFinal
	driver.request = TurnRequest{WorkspaceID: "ws_test", ConnectorName: "WSL", RequireConnector: true}
	prompt := strings.Repeat("x", 30)
	if len([]byte(prompt)) > driver.maxPromptBytes {
		t.Fatal("fixture raw prompt already exceeds bound")
	}
	if _, err := driver.FollowUp(context.Background(), prompt); err == nil || !strings.Contains(err.Error(), "follow-up exceeds") {
		t.Fatalf("routed oversized follow-up error=%v", err)
	}
}

func TestSendActivationWaitsForReadyControlBeforeSingleClick(t *testing.T) {
	expression := activateSendExpression()
	for _, required := range []string{"attempt<40", "await sleep(100)", "send.click();return {activated:true}", "send control did not become ready"} {
		if !strings.Contains(expression, required) {
			t.Fatalf("send activation expression missing %q", required)
		}
	}
	if strings.Count(expression, "send.click()") != 1 {
		t.Fatalf("send activation must click at most once per evaluation: %q", expression)
	}
}

func TestDriverExpressionsNeverSendConversationBackendRequests(t *testing.T) {
	expressions := []string{
		domSnapshotExpression(),
		configureControlsExpression("GPT-5.6 Sol"),
		attachPromptExpression("task", "CodeMCP"),
		activateSendExpression(),
		stopExpression(),
	}
	for _, expression := range expressions {
		lower := strings.ToLower(expression)
		for _, forbidden := range []string{"backend-api/f/conversation", "backend-api/conversation", "fetch("} {
			if strings.Contains(lower, forbidden) {
				t.Fatalf("driver expression calls undocumented conversation backend %q", forbidden)
			}
		}
	}
}

func TestConfigureControlsExpressionOnlySelectsModel(t *testing.T) {
	expression := strings.ToLower(configureControlsExpression("GPT-5.6 Sol"))
	for _, forbidden := range []string{"aria-valuenow", "aria-valuetext", "data-codex-intelligence-trigger", "data-model-picker-power-slider"} {
		if strings.Contains(expression, forbidden) {
			t.Fatalf("model control expression still contains removed non-model control %q", forbidden)
		}
	}
}

func TestAttachPromptExpressionUsesDirectConnectorMentionWithoutCMDKSelection(t *testing.T) {
	if got, want := connectorRoutePrefix("WSL"), "@WSL "; got != want {
		t.Fatalf("connector route prefix=%q want=%q", got, want)
	}
	expression := attachPromptExpression("Workspace ID: ws_5ad2e1f68cd35a46\n\ntask", "WSL")
	for _, required := range []string{
		`"@WSL "`,
		`"Workspace ID: ws_5ad2e1f68cd35a46\n\ntask"`,
		"c.innerText||c.textContent",
		"app-mention-display-name",
		"data-keyword",
		"aria-label",
		"raw.startsWith(value)",
	} {
		if !strings.Contains(expression, required) {
			t.Fatalf("connector mention expression missing %q", required)
		}
	}
	if strings.Contains(expression, `"@WSL ws_5ad2e1f68cd35a46`) {
		t.Fatal("connector route must not duplicate workspace ID outside the prompt body")
	}
	for _, forbidden := range []string{"cmdk", "data-list-navigation-item", ".click()", "Personalized", "Unpersonalized"} {
		if strings.Contains(expression, forbidden) {
			t.Fatalf("direct connector mention unexpectedly depends on picker behavior %q", forbidden)
		}
	}
	if strings.Contains(expression, "clone.textContent") {
		t.Fatal("connector prompt integrity must not use detached textContent because it drops rendered newlines")
	}
}

func TestResponseProjectionUsesAnswerRootsInsteadOfWholeAssistantContainer(t *testing.T) {
	expression := domSnapshotExpression()
	for _, required := range []string{"answerRootSelector", "data-markdown-text-style", "data-streaming-response-status", "latest_assistant_text:answerText"} {
		if !strings.Contains(expression, required) {
			t.Fatalf("response projection missing %q", required)
		}
	}
	if strings.Contains(expression, "latest_assistant_text:(latest?.innerText") {
		t.Fatal("response projection regressed to whole assistant-container text")
	}
}
