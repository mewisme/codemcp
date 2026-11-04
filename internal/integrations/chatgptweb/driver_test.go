package chatgptweb

import (
	"context"
	"errors"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"go.mewis.me/codemcp/internal/integrations/browser"
)

// Connector names in tests are injected like AgentBackendSettings. They must
// use a mock connector name instead of relying on the local user's config.
const testConnectorName = "Fixture Connector"

func TestConnectorRetryPriorityOrder(t *testing.T) {
	want := []string{"Primary", "Secondary", "Primary", "Secondary"}
	if actual := orderedConnectorAttempts([]string{"Primary", "Secondary"}, 2); !reflect.DeepEqual(actual, want) {
		t.Fatalf("connector retry order = %v, want %v", actual, want)
	}
}

func TestConnectorCandidatesFallBackBeforeSending(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.attachConnectorCount = 1
	tab.connectorProbeFailures = 14
	driver := testDriver(t, tab)
	driver.controlTimeout = 4 * time.Second
	driver.turnTimeout = 9 * time.Second
	result, err := driver.Start(context.Background(), TurnRequest{
		Prompt: "task", WorkspaceID: "ws_test", ConnectorNames: []string{"Primary", "Secondary"}, RequireConnector: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if result.Connector != "Secondary" || result.ConnectorRoute != ConnectorRouteMenu || tab.sendCalls != 1 || tab.attachCalls != 1 {
		t.Fatalf("fallback result=%#v sends=%d attachments=%d", result, tab.sendCalls, tab.attachCalls)
	}
	if len(tab.connectorMenuSelections) < 2 || !strings.Contains(tab.connectorMenuSelections[0], jsString("Primary")) ||
		!strings.Contains(tab.connectorMenuSelections[len(tab.connectorMenuSelections)-1], jsString("Secondary")) {
		t.Fatalf("priority not preserved: %v", tab.connectorMenuSelections)
	}
}

type driverFakeTab struct {
	mu sync.Mutex

	done chan struct{}
	err  error

	navigations []string
	// Simulates a WebView2 Navigate callback that acknowledges navigation
	// without leaving about:blank until the next identical navigate.
	recoverOnSecondNavigate     []domSnapshot
	recoverEvalOnSecondNavigate bool
	closed                      bool
	stopCalls                   int
	attachCalls                 int
	sendCalls                   int

	surfaces                         []domSnapshot
	surfaceAt                        int
	surfaceErrorsRemaining           int
	surfaceHangRemaining             int
	controls                         controlResult
	controlsErr                      error
	controlsUntilTimeout             bool
	probe                            controlCapabilities
	probeErr                         error
	probeUntilTimeout                bool
	probeCalls                       int
	probeControlAppearsAfter         int
	thinkCalls                       int
	thinkErr                         error
	thinkUntilTimeout                bool
	thinkResult                      freeThinkResult
	thinkExpressions                 []string
	onboardingCalls                  int
	onboardingClickCalls             int
	onboardingErr                    error
	onboardingPending                bool
	onboardingNeverClears            bool
	onboardingPendingPolls           int
	onboardingClicked                bool
	chatModeCalls                    int
	chatModeErr                      error
	paidSliderCalls                  int
	selectedEffortVerified           bool
	selectedEffortInspections        int
	paidSliderUntilTimeout           bool
	effortMenu                       effortMenuSnapshot
	effortMenuInspections            int
	effortMenuSelections             int
	effortMenuSelectionExpression    string
	paidSliderErr                    error
	paidSlider                       paidSliderSnapshot
	sliderAdjustmentCalls            int
	sliderAdjustmentErr              error
	sliderAdjustment                 sliderAdjustmentResult
	recoveryCalls                    int
	recoveryErr                      error
	recoveryFailures                 int
	modelPopoverOpen                 bool
	modelPopoverEscapes              int
	focusCalls                       int
	focusErr                         error
	focusFailures                    int
	composerFocused                  bool
	attachText                       string
	attachTextResponses              []string
	attachConnectorCount             int
	connectorProbeFailures           int
	connectorMenuSelections          []string
	connectorMenuUnavailable         bool
	connectorMenuStaysOpen           bool
	connectorMenuLeavesOverlayOnMiss bool
	connectorMenuLoadAfter           time.Duration
	connectorMenuFirstSeen           time.Time
	connectorMenuAvailableAfterReset int
	connectorResetCount              int
	connectorResetFailAfter          int
	connectorTypedVerified           bool
	plainAttachText                  string
	plainAttachCalls                 int
	plainNativeEnabled               bool
	plainNativeText                  string
	plainNativeChunks                []string
	mentionPickerOpen                bool
	mentionPickerEscapes             int
	mentionPickerNativeEscapeDropped bool
	mentionPickerDOMEscapes          int
	plainSendCalls                   int
	plainSendExpression              string
	attachErr                        error
	keyboardKeys                     []string
	keyboardText                     []string
	keyboardErr                      error
	keyboardAtDropped                bool
	keyboardAtDuplicates             bool
	keyboardAtDuplicated             bool
	keyboardAtReady                  bool
	keyboardAtFallbacks              int
	keyboardAtAppearsAfter           time.Duration
	keyboardAtPressedAt              time.Time
	primeCalls                       int
	primeErr                         error
	primeFailures                    int
	send                             sendResult
	sendErr                          error
	documentScripts                  int
	scriptBeforeNavigation           bool
	documentScriptErr                error
	copyEvaluations                  int
}

func newDriverFakeTab() *driverFakeTab {
	return &driverFakeTab{
		done:             make(chan struct{}),
		probe:            controlCapabilities{Origin: "https://chatgpt.com", ComposerCount: 1, ThinkControlCount: 1},
		controls:         controlResult{ModelVerified: true},
		send:             sendResult{Activated: true},
		sliderAdjustment: sliderAdjustmentResult{Verified: true},
		thinkResult:      freeThinkResult{Verified: true, Reason: "verified"},
		composerFocused:  true,
	}
}

func (tab *driverFakeTab) ID() string { return "driver-tab" }

func (tab *driverFakeTab) Navigate(_ context.Context, url string) error {
	tab.mu.Lock()
	defer tab.mu.Unlock()
	tab.navigations = append(tab.navigations, url)
	if len(tab.navigations) == 2 && len(tab.recoverOnSecondNavigate) != 0 {
		tab.surfaces = append([]domSnapshot(nil), tab.recoverOnSecondNavigate...)
		tab.surfaceAt = 0
		if tab.recoverEvalOnSecondNavigate {
			tab.surfaceErrorsRemaining = 0
			tab.surfaceHangRemaining = 0
		}
	}
	tab.scriptBeforeNavigation = tab.documentScripts > 0
	return nil
}

func (tab *driverFakeTab) InstallDocumentScript(_ context.Context, source string) error {
	tab.mu.Lock()
	defer tab.mu.Unlock()
	if tab.documentScriptErr != nil {
		return tab.documentScriptErr
	}
	if !strings.Contains(source, "offline-fixture-only") {
		return errors.New("non-fixture document script")
	}
	tab.documentScripts++
	return nil
}

func (tab *driverFakeTab) Evaluate(ctx context.Context, expression string, result any) error {
	tab.mu.Lock()
	defer tab.mu.Unlock()
	switch {
	case strings.Contains(expression, "/*codemcp:page-copy*/") ||
		strings.Contains(expression, "/*codemcp:assistant-copy-fixture*/"):
		tab.copyEvaluations++
		return errors.New("managed agent result must never activate Copy")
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
		if tab.surfaceHangRemaining > 0 {
			tab.surfaceHangRemaining--
			<-ctx.Done()
			return ctx.Err()
		}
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
		if tab.probeCalls <= tab.probeControlAppearsAfter {
			value.ModelControlCount = 0
			value.ThinkControlCount = 0
		}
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
		if tab.paidSliderUntilTimeout {
			<-ctx.Done()
			return ctx.Err()
		}
		if tab.paidSliderErr != nil {
			return tab.paidSliderErr
		}
		value, ok := result.(*paidSliderSnapshot)
		if !ok {
			return errors.New("paid slider inspection result type mismatch")
		}
		*value = tab.paidSlider
		return nil
	case strings.Contains(expression, "/*codemcp:effort-menu-inspect*/"):
		tab.effortMenuInspections++
		value, ok := result.(*effortMenuSnapshot)
		if !ok {
			return errors.New("effort menu inspection result type mismatch")
		}
		*value = tab.effortMenu
		return nil
	case strings.Contains(expression, "/*codemcp:effort-menu-select*/"):
		tab.effortMenuSelections++
		tab.effortMenuSelectionExpression = expression
		value, ok := result.(*sliderAdjustmentResult)
		if !ok {
			return errors.New("effort menu selection result type mismatch")
		}
		*value = sliderAdjustmentResult{Verified: true, Changed: true}
		return nil
	case strings.Contains(expression, "/*codemcp:paid-slider-focus*/"):
		tab.sliderAdjustmentCalls++
		if tab.sliderAdjustmentErr != nil {
			return tab.sliderAdjustmentErr
		}
		value, ok := result.(*focusedPaidSlider)
		if !ok {
			return errors.New("paid slider focus result type mismatch")
		}
		*value = focusedPaidSlider{Focused: tab.paidSlider.Available, Minimum: tab.paidSlider.Minimum, Maximum: tab.paidSlider.Maximum, Current: tab.paidSlider.Current}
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
	case strings.Contains(expression, "/*codemcp:popover-status*/"):
		value, ok := result.(*modelPopoverStatusResult)
		if !ok {
			return errors.New("model popover status result type mismatch")
		}
		*value = modelPopoverStatusResult{Open: tab.modelPopoverOpen}
		return nil
	case strings.Contains(expression, "/*codemcp:keyboard-prime*/"):
		tab.primeCalls++
		if tab.primeFailures > 0 {
			tab.primeFailures--
			return errors.New("transient blank-tab bootstrap")
		}
		if tab.primeErr != nil {
			return tab.primeErr
		}
		value, ok := result.(*keyboardPrimeResult)
		if !ok {
			return errors.New("keyboard prime result type mismatch")
		}
		*value = keyboardPrimeResult{Ready: true}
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
	case strings.Contains(expression, "/*codemcp:focus-status*/"):
		value, ok := result.(*composerFocusResult)
		if !ok {
			return errors.New("focus status result type mismatch")
		}
		*value = composerFocusResult{Focused: tab.composerFocused}
		return nil
	case strings.Contains(expression, "/*codemcp:connector-reset*/"):
		tab.connectorResetCount++
		if tab.connectorResetFailAfter > 0 && tab.connectorResetCount >= tab.connectorResetFailAfter {
			return errors.New("fixture composer reset rejected")
		}
		if tab.connectorMenuAvailableAfterReset > 0 && tab.connectorResetCount >= tab.connectorMenuAvailableAfterReset {
			tab.connectorMenuUnavailable = false
		}
		tab.keyboardAtReady = false
		tab.keyboardAtDuplicated = false
		value, ok := result.(*composerResetResult)
		if !ok {
			return errors.New("connector reset result type mismatch")
		}
		*value = composerResetResult{Ready: true}
		return nil
	case strings.Contains(expression, "/*codemcp:connector-at-trigger*/"):
		value, ok := result.(*connectorAtTriggerStatus)
		if !ok {
			return errors.New("native @ trigger result type mismatch")
		}
		waiting := tab.keyboardAtReady && tab.keyboardAtAppearsAfter > 0 && time.Since(tab.keyboardAtPressedAt) < tab.keyboardAtAppearsAfter
		*value = connectorAtTriggerStatus{Ready: tab.keyboardAtReady && !tab.keyboardAtDuplicated && !waiting, Empty: (!tab.keyboardAtReady || waiting) && !tab.keyboardAtDuplicated, Duplicate: tab.keyboardAtDuplicated}
		return nil
	case strings.Contains(expression, "/*codemcp:selected-effort-inspect*/"):
		value, ok := result.(*selectedEffortSnapshot)
		if !ok {
			return errors.New("selected effort result type mismatch")
		}
		tab.selectedEffortInspections++
		*value = selectedEffortSnapshot{Verified: tab.selectedEffortVerified}
		return nil
	case strings.Contains(expression, "/*codemcp:native-text-status*/"):
		value, ok := result.(*nativeTextStatus)
		if !ok {
			return errors.New("native text status result type mismatch")
		}
		*value = nativeTextStatus{Ready: len(tab.keyboardText) > 0 || tab.plainNativeText != ""}
		return nil
	case strings.Contains(expression, "/*codemcp:connector-probe*/"):
		value, ok := result.(*connectorProbeResult)
		if !ok {
			return errors.New("connector probe result type mismatch")
		}
		confirmed := tab.attachConnectorCount == 1 || (tab.connectorTypedVerified && len(tab.keyboardText) > 0)
		if tab.connectorProbeFailures > 0 {
			tab.connectorProbeFailures--
			confirmed = false
		}
		*value = connectorProbeResult{Confirmed: confirmed, PlainPrefix: !confirmed, Focused: true}
		return nil
	case strings.Contains(expression, "/*codemcp:connector-menu-select*/"):
		value, ok := result.(*connectorMenuSelectResult)
		if !ok {
			return errors.New("connector menu selection result type mismatch")
		}
		tab.connectorMenuSelections = append(tab.connectorMenuSelections, expression)
		clicked := tab.attachConnectorCount == 1 && !tab.connectorMenuUnavailable
		if tab.connectorMenuLoadAfter > 0 {
			if tab.connectorMenuFirstSeen.IsZero() {
				tab.connectorMenuFirstSeen = time.Now()
			}
			if time.Since(tab.connectorMenuFirstSeen) < tab.connectorMenuLoadAfter {
				clicked = false
			}
		}
		if !clicked && tab.connectorMenuLeavesOverlayOnMiss {
			tab.mentionPickerOpen = true
		}
		if clicked && tab.connectorMenuStaysOpen {
			tab.mentionPickerOpen = true
		}
		count := 0
		if clicked {
			count = 1
		}
		*value = connectorMenuSelectResult{Ready: true, Clicked: clicked, Matches: count, AvailableItems: 1}
		return nil
	case strings.Contains(expression, "/*codemcp:mention-picker-status*/"):
		value, ok := result.(*connectorPickerStatus)
		if !ok {
			return errors.New("mention picker status result type mismatch")
		}
		*value = connectorPickerStatus{Open: tab.mentionPickerOpen}
		return nil
	case strings.Contains(expression, "/*codemcp:mention-picker-dismiss*/"):
		value, ok := result.(*struct {
			Attempted bool `json:"attempted"`
		})
		if !ok {
			return errors.New("mention picker DOM dismissal result type mismatch")
		}
		value.Attempted = tab.mentionPickerOpen
		if tab.mentionPickerOpen {
			tab.mentionPickerDOMEscapes++
			tab.mentionPickerOpen = false
		}
		return nil
	case strings.Contains(expression, "/*codemcp:attach-plain*/"):
		tab.plainAttachCalls++
		if tab.attachErr != nil {
			return tab.attachErr
		}
		value, ok := result.(*promptAttachResult)
		if !ok {
			return errors.New("plain attach result type mismatch")
		}
		*value = promptAttachResult{Text: tab.plainAttachText, ConnectorCount: 0}
		return nil
	case strings.Contains(expression, "/*codemcp:verify-plain*/"):
		tab.plainAttachCalls++
		if tab.attachErr != nil {
			return tab.attachErr
		}
		value, ok := result.(*promptAttachResult)
		if !ok {
			return errors.New("native plain prompt proof result type mismatch")
		}
		text := tab.plainNativeText
		if tab.plainAttachText != "" {
			text = tab.plainAttachText
		}
		*value = promptAttachResult{Text: text, ConnectorCount: 0}
		return nil
	case strings.Contains(expression, "/*codemcp:send-plain*/"):
		tab.plainSendCalls++
		tab.plainSendExpression = expression
		if tab.sendErr != nil {
			return tab.sendErr
		}
		value, ok := result.(*sendResult)
		if !ok {
			return errors.New("plain send result type mismatch")
		}
		*value = tab.send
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
		body := tab.attachText
		if len(tab.attachTextResponses) > 0 {
			body = tab.attachTextResponses[0]
			tab.attachTextResponses = tab.attachTextResponses[1:]
		}
		*value = promptAttachResult{Text: body, ConnectorCount: tab.attachConnectorCount}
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

func (tab *driverFakeTab) PressKey(_ context.Context, key string) error {
	tab.mu.Lock()
	defer tab.mu.Unlock()
	tab.keyboardKeys = append(tab.keyboardKeys, key)
	if key == "ArrowLeft" || key == "ArrowRight" {
		if tab.keyboardErr != nil {
			return tab.keyboardErr
		}
		if tab.sliderAdjustmentErr != nil {
			return tab.sliderAdjustmentErr
		}
		if tab.sliderAdjustment.Verified {
			value, err := strconv.Atoi(tab.paidSlider.Current)
			if err == nil {
				if key == "ArrowLeft" {
					value--
				} else {
					value++
				}
				tab.paidSlider.Current = strconv.Itoa(value)
			}
		}
	}
	if key == "\x1b" && tab.modelPopoverOpen {
		tab.modelPopoverEscapes++
		if tab.keyboardErr == nil {
			tab.modelPopoverOpen = false
		}
	}
	if key == "\x1b" && tab.mentionPickerOpen && tab.keyboardErr == nil && !tab.mentionPickerNativeEscapeDropped {
		tab.mentionPickerOpen = false
		tab.mentionPickerEscapes++
	}
	if key == "@" {
		tab.composerFocused = true
		if !tab.keyboardAtDropped && tab.keyboardErr == nil {
			tab.keyboardAtReady = true
			tab.keyboardAtDuplicated = tab.keyboardAtDuplicates
			tab.keyboardAtPressedAt = time.Now()
		}
	}
	return tab.keyboardErr
}

func (tab *driverFakeTab) InsertText(_ context.Context, value string) error {
	tab.mu.Lock()
	defer tab.mu.Unlock()
	if value == "@" {
		tab.keyboardAtFallbacks++
		if tab.keyboardErr == nil {
			tab.keyboardAtReady = true
		}
		return tab.keyboardErr
	}
	if strings.HasPrefix(value, "@") {
		if !tab.plainNativeEnabled {
			return errors.New("native plain insertion unavailable in this fake")
		}
		tab.mentionPickerOpen = true
		tab.plainNativeChunks = append(tab.plainNativeChunks, value)
		tab.plainNativeText += value
		return tab.keyboardErr
	}
	if tab.plainNativeEnabled && len(tab.plainNativeChunks) > 0 {
		tab.plainNativeChunks = append(tab.plainNativeChunks, value)
		tab.plainNativeText += value
		return tab.keyboardErr
	}
	tab.keyboardText = append(tab.keyboardText, value)
	return tab.keyboardErr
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

func TestDriverStreamsChangedVisibleReasoningWithoutFinalizingIt(t *testing.T) {
	tab := newDriverFakeTab()
	fresh := readySurface()
	working := fresh
	working.UserTurns, working.AssistantTurns, working.Generating = 1, 1, true
	working.LatestAssistantTurnKey = "new-turn"
	working.LatestAssistantReasoningTurnKey = "new-turn"
	working.LatestAssistantReasoningText = "First thought"
	updated := working
	updated.LatestAssistantReasoningText = "First thought\nSecond thought"
	tool := updated
	tool.ToolActive = true
	tool.LatestAssistantReasoningText = "Tool request secret"
	final := updated
	final.Generating = false
	final.LatestAssistantText = "Final answer"
	final.CompletionActionVisible = true
	tab.setSurfaces(fresh, fresh, working, updated, tool, final)
	tab.attachText = "public task"
	driver := testDriver(t, tab)
	var observed []string
	driver.SetReasoningObserver(func(text string) { observed = append(observed, text) })
	result, err := driver.Start(context.Background(), TurnRequest{Prompt: "public task", WorkspaceID: "ws_test"})
	if err != nil {
		t.Fatal(err)
	}
	if result.State != TurnFinal || result.Text != "Final answer" {
		t.Fatalf("reasoning changed final result: %+v", result)
	}
	if len(observed) != 2 || observed[0] != "First thought" || observed[1] != "Second thought" {
		t.Fatalf("reasoning progression was not deduplicated or tool data escaped: %#v", observed)
	}
}

func TestReasoningTrackerFencesPreviousTurnsAndNavigation(t *testing.T) {
	baseline := readySurface()
	baseline.UserTurns, baseline.AssistantTurns = 1, 1
	var observed []string
	tracker := &reasoningTracker{baseline: baseline, path: baseline.Path, emit: func(text string) { observed = append(observed, text) }}
	now := baseline
	now.LatestAssistantTurnKey, now.LatestAssistantReasoningTurnKey = "next", "next"
	now.LatestAssistantReasoningText = "Private old turn"
	tracker.observe(now)
	now.UserTurns, now.AssistantTurns = 2, 2
	now.LatestAssistantReasoningTurnKey = "stale-key"
	tracker.observe(now)
	now.LatestAssistantReasoningTurnKey = "next"
	now.LatestAssistantReasoningText = "  Current visible text  "
	tracker.observe(now)
	tracker.observe(now)
	now.Path = "/c/current"
	tracker.observe(now)
	now.LatestAssistantReasoningText = "After SPA transition"
	tracker.observe(now)
	now.Path = "/c/unrelated"
	tracker.observe(now)
	now.Path = "/c/current"
	now.LatestAssistantReasoningText = "Must not revive"
	tracker.observe(now)
	if len(observed) != 2 || observed[0] != "Current visible text" || observed[1] != "After SPA transition" {
		t.Fatalf("tracker failed turn/path fencing or deduplication: %#v", observed)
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

func TestDriverRecoversWhenNativeNavigateAcknowledgedButWebViewStaysBlank(t *testing.T) {
	tab := newDriverFakeTab()
	blank := domSnapshot{Origin: "null", Path: "blank"}
	fresh := readySurface()
	submitted := fresh
	submitted.UserTurns, submitted.AssistantTurns, submitted.Generating = 1, 1, true
	final := fresh
	final.UserTurns, final.AssistantTurns = 1, 1
	final.LatestAssistantText, final.CompletionActionVisible = "recovered", true
	tab.setSurfaces(blank)
	tab.recoverOnSecondNavigate = []domSnapshot{fresh, fresh, submitted, final, final}
	tab.attachText = "task"
	driver := testDriver(t, tab)
	result, err := driver.Start(context.Background(), TurnRequest{Prompt: "task"})
	if err != nil {
		t.Fatal(err)
	}
	if result.Text != "recovered" || tab.attachCalls != 1 || tab.sendCalls != 1 ||
		len(tab.navigations) != 2 || tab.navigations[0] != TemporaryChatURL || tab.navigations[1] != TemporaryChatURL {
		t.Fatalf("native recovery result=%#v, nav=%#v attach=%d send=%d", result, tab.navigations, tab.attachCalls, tab.sendCalls)
	}
}

func TestDriverFinalResultIsLiteralDOMPlaintextWithoutAutomaticCopy(t *testing.T) {
	tab := newDriverFakeTab()
	fresh := readySurface()
	submitted := fresh
	submitted.UserTurns, submitted.AssistantTurns, submitted.Generating = 1, 1, true
	final := fresh
	final.UserTurns, final.AssistantTurns = 1, 1
	final.LatestAssistantText = "Readable answer with two lines\nand no Markdown capture"
	final.CompletionActionVisible = true
	final.LatestAssistantTurnKey = "verified-final-key"
	tab.setSurfaces(fresh, fresh, submitted, final, final)
	tab.attachText = "task"
	driver := testDriver(t, tab)
	result, err := driver.Start(context.Background(), TurnRequest{Prompt: "task"})
	if err != nil {
		t.Fatal(err)
	}
	if result.State != TurnFinal || result.Text != final.LatestAssistantText ||
		result.ResultFormat != "" && result.ResultFormat != "plaintext" ||
		tab.documentScripts != 0 || tab.copyEvaluations != 0 ||
		tab.attachCalls != 1 || tab.sendCalls != 1 {
		t.Fatalf("DOM fallback must not invoke Copy or interception: result=%#v scripts=%d copy=%d attach=%d send=%d",
			result, tab.documentScripts, tab.copyEvaluations, tab.attachCalls, tab.sendCalls)
	}
}

func TestDriverRecoversWhenNativeNavigationMakesDOMEvaluationFailUntilRetry(t *testing.T) {
	tab := newDriverFakeTab()
	blank := domSnapshot{Origin: "null", Path: "blank"}
	fresh := readySurface()
	submitted := fresh
	submitted.UserTurns, submitted.AssistantTurns, submitted.Generating = 1, 1, true
	final := fresh
	final.UserTurns, final.AssistantTurns = 1, 1
	final.LatestAssistantText, final.CompletionActionVisible = "recovered after evaluation failure", true
	tab.setSurfaces(blank)
	tab.surfaceErrorsRemaining = 10000 // No successful DOM sample before retry.
	tab.recoverOnSecondNavigate = []domSnapshot{fresh, fresh, submitted, final, final}
	tab.recoverEvalOnSecondNavigate = true
	tab.attachText = "task"
	driver := testDriver(t, tab)
	got, err := driver.Start(context.Background(), TurnRequest{Prompt: "task"})
	if err != nil {
		t.Fatal(err)
	}
	if got.Text != "recovered after evaluation failure" || len(tab.navigations) != 2 ||
		tab.attachCalls != 1 || tab.sendCalls != 1 {
		t.Fatalf("missing bounded recovery or exactly-once prompt: result=%#v navigation=%v attach=%d send=%d",
			got, tab.navigations, tab.attachCalls, tab.sendCalls)
	}
}

func TestDriverRecoversWhenNativeDOMEvaluationHangsUntilContextDeadline(t *testing.T) {
	tab := newDriverFakeTab()
	fresh := readySurface()
	submitted := fresh
	submitted.UserTurns, submitted.AssistantTurns, submitted.Generating = 1, 1, true
	final := fresh
	final.UserTurns, final.AssistantTurns = 1, 1
	final.LatestAssistantText, final.CompletionActionVisible = "recovered from hung native evaluation", true
	tab.setSurfaces(domSnapshot{Origin: "null", Path: "blank"})
	tab.surfaceHangRemaining = 10000
	tab.recoverOnSecondNavigate = []domSnapshot{fresh, fresh, submitted, final, final}
	tab.recoverEvalOnSecondNavigate = true
	tab.attachText = "task"
	driver := testDriver(t, tab)
	got, err := driver.Start(context.Background(), TurnRequest{Prompt: "task"})
	if err != nil {
		t.Fatal(err)
	}
	if got.Text != final.LatestAssistantText || len(tab.navigations) != 2 ||
		tab.attachCalls != 1 || tab.sendCalls != 1 {
		t.Fatalf("hung browser evaluation was not recovered without duplicate prompt: result=%#v nav=%v attach=%d send=%d",
			got, tab.navigations, tab.attachCalls, tab.sendCalls)
	}
}

func TestDriverFailsClosedWhenNavigationEvaluationNeverSucceeds(t *testing.T) {
	tab := newDriverFakeTab()
	tab.surfaceErrorsRemaining = 10000
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "must not send"})
	if !IsDriverErrorCode(err, ErrorUIContract) ||
		!strings.Contains(err.Error(), "never reached the ChatGPT page") ||
		len(tab.navigations) != 2 || tab.attachCalls != 0 || tab.sendCalls != 0 {
		t.Fatalf("unverified navigation must never send: err=%v navigations=%v attach=%d send=%d",
			err, tab.navigations, tab.attachCalls, tab.sendCalls)
	}
}

func TestDriverDoesNotSubmitWhileDesktopRemainsOnAboutBlank(t *testing.T) {
	tab := newDriverFakeTab()
	tab.setSurfaces(domSnapshot{Origin: "null", Path: "blank"})
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "do not send"})
	if !IsDriverErrorCode(err, ErrorUIContract) || !strings.Contains(err.Error(), "navigation remained blank after retry") {
		t.Fatalf("stalled navigation error=%v", err)
	}
	if len(tab.navigations) != 2 || tab.navigations[0] != TemporaryChatURL ||
		tab.navigations[1] != TemporaryChatURL || tab.attachCalls != 0 || tab.sendCalls != 0 {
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

func TestDriverRejectsCorruptPlainFallbackAfterConnectorMismatch(t *testing.T) {
	tab := newDriverFakeTab()
	tab.setSurfaces(readySurface(), readySurface())
	tab.attachText = "task"
	tab.attachConnectorCount = 0
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", WorkspaceID: "ws_test", ConnectorName: "CodeMCP", RequireConnector: true})
	if !IsDriverErrorCode(err, ErrorUIContract) {
		t.Fatalf("error=%v", err)
	}
}

func TestDriverRequiresWorkspaceIDForManagedConnectorContext(t *testing.T) {
	tab := newDriverFakeTab()
	tab.setSurfaces(readySurface(), readySurface())
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", ConnectorName: testConnectorName, RequireConnector: true})
	if !IsDriverErrorCode(err, ErrorConnectorMismatch) || !strings.Contains(err.Error(), "workspace ID") {
		t.Fatalf("error=%v", err)
	}
	if len(tab.navigations) != 0 {
		t.Fatalf("missing workspace route navigated browser: %v", tab.navigations)
	}
}

func TestDriverAcceptsEquivalentComposerLineEndings(t *testing.T) {
	tab := newDriverFakeTab()
	fresh := readySurface()
	submitted := fresh
	submitted.UserTurns, submitted.AssistantTurns, submitted.Generating = 1, 1, true
	final := fresh
	final.UserTurns, final.AssistantTurns = 1, 1
	final.LatestAssistantText, final.CompletionActionVisible = "done", true
	tab.setSurfaces(fresh, fresh, submitted, final)
	tab.attachText = "bootstrap\r\nwith\r\nlayout\r\n\r\ntask with different formatting"
	tab.attachConnectorCount = 1
	driver := testDriver(t, tab)
	result, err := driver.Start(context.Background(), TurnRequest{
		Bootstrap: "bootstrap\nwith\nlayout", Prompt: "task with different formatting",
		WorkspaceID: "ws_test", ConnectorName: testConnectorName, RequireConnector: true,
	})
	if err != nil {
		t.Fatalf("equivalent line endings must not fail the turn: %v", err)
	}
	if result.Text != "done" {
		t.Fatalf("result=%#v", result)
	}
}

func TestPromptIntegrityPreservesCodeAndYAMLIndentation(t *testing.T) {
	tests := []struct {
		name   string
		actual string
		valid  bool
	}{
		{"same code", "```yaml\nservices:\n\n  api:\n    image: go\n```", true},
		{"windows line endings", "```yaml\r\nservices:\r\n\r\n  api:\r\n    image: go\r\n```", true},
		{"changed indent", "```yaml\nservices:\n api:\n    image: go\n```", false},
		{"missing newline", "```yaml services:\n  api:\n    image: go\n```", false},
		{"removed blank line", "```yaml\nservices:\n  api:\n    image: go\n```", false},
		{"changed inline spacing", "```yaml\nservices:\n   api:\n    image: go\n```", false},
	}
	expected := "```yaml\nservices:\n\n  api:\n    image: go\n```"
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := normalizePromptForIntegrity(tc.actual) == normalizePromptForIntegrity(expected); got != tc.valid {
				t.Fatalf("integrity equality=%t want=%t for %q", got, tc.valid, tc.actual)
			}
		})
	}
}

func TestDriverRejectsComposerContentMutation(t *testing.T) {
	tab := newDriverFakeTab()
	tab.setSurfaces(readySurface(), readySurface())
	tab.attachText = "task with CHANGED content"
	tab.attachConnectorCount = 1
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{
		Prompt: "task with original content", WorkspaceID: "ws_test", ConnectorName: testConnectorName, RequireConnector: true,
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
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", WorkspaceID: "ws_test", ConnectorName: testConnectorName, RequireConnector: true})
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
	driver.request = TurnRequest{WorkspaceID: "ws_test", ConnectorName: testConnectorName, RequireConnector: true}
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
	for _, required := range []string{"await pollUI(", "},4000,uiPollControl)", "send.click();return true", "send control did not become ready", "connectorAtStart(current,chosen[0])"} {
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

func TestAttachPromptRequiresResolvedConnectorMention(t *testing.T) {
	if got, want := connectorRoutePrefix(testConnectorName), "@"+testConnectorName+" "; got != want {
		t.Fatalf("connector route prefix=%q want=%q", got, want)
	}
	expression := attachPromptExpression("Workspace ID: ws_5ad2e1f68cd35a46\n\ntask", testConnectorName)
	for _, required := range []string{
		`"Workspace ID: ws_5ad2e1f68cd35a46\n\ntask"`,
		"connectorTokens(c,name)",
		"if(name&&chosen.length!==1)",
		"if(name&&after.length!==1)",
		"connectorAtStart(c,after[0])",
		"app-mention-display-name",
		"data-keyword",
		"aria-label",
	} {
		if !strings.Contains(expression, required) {
			t.Fatalf("connector mention expression missing %q", required)
		}
	}
	for _, forbidden := range []string{"cmdk", "data-list-navigation-item", ".click()", "Personalized", "Unpersonalized", "const value=route+", "else{prefixes=[route]"} {
		if strings.Contains(expression, forbidden) {
			t.Fatalf("connector verification contains unsafe fallback %q", forbidden)
		}
	}
	if strings.Contains(expression, "clone.textContent") {
		t.Fatal("connector prompt integrity must not use detached textContent because it drops rendered newlines")
	}
	probe := probeConnectorExpression(testConnectorName)
	if !strings.Contains(probe, "chosen.length===1") || !strings.Contains(probe, "connectorAtStart(c,chosen[0])") {
		t.Fatal("connector probe must require one structured mention at the composer start")
	}
}

func TestNativeConnectorKeyboardActivationPrecedesPromptAndSend(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.attachConnectorCount = 1
	driver := testDriver(t, tab)
	result, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", WorkspaceID: "ws_test", ConnectorName: testConnectorName, RequireConnector: true})
	if err != nil {
		t.Fatal(err)
	}
	if result.ConnectorRoute != ConnectorRouteMenu {
		t.Fatalf("floating menu did not win first priority: %q", result.ConnectorRoute)
	}
	if got := strings.Join(tab.keyboardKeys, "|"); got != "@" {
		t.Fatalf("native keys=%q want @ only", got)
	}
	if len(tab.keyboardText) != 0 || len(tab.connectorMenuSelections) != 1 || !strings.Contains(tab.connectorMenuSelections[0], jsString(testConnectorName)) || tab.attachCalls != 1 || tab.sendCalls != 1 {
		t.Fatalf("menu activation or submission changed: text=%v selections=%v attach=%d send=%d", tab.keyboardText, len(tab.connectorMenuSelections), tab.attachCalls, tab.sendCalls)
	}
}

func TestDuplicateNativeAtTriggerIsClearedBeforeConnectorRouting(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.keyboardAtDuplicates = true
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := enterConnectorAtTrigger(ctx, tab, tab); err != nil {
		t.Fatalf("duplicate @ was not recovered: %v", err)
	}
	if tab.keyboardAtDuplicated || !tab.keyboardAtReady || tab.keyboardAtFallbacks != 1 ||
		len(tab.keyboardKeys) != 1 || tab.keyboardKeys[0] != "@" {
		t.Fatalf("duplicate @ remained after bounded reset: ready=%t duplicated=%t fallback=%d keys=%v",
			tab.keyboardAtReady, tab.keyboardAtDuplicated, tab.keyboardAtFallbacks, tab.keyboardKeys)
	}
}

func TestConnectorTriggerDoesNotTypeSecondAtIntoExistingComposer(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.keyboardAtReady = true
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := enterConnectorAtTrigger(ctx, tab, tab); err != nil {
		t.Fatal(err)
	}
	if len(tab.keyboardKeys) != 0 || tab.keyboardAtFallbacks != 0 || !tab.keyboardAtReady {
		t.Fatalf("existing @ must be reused without another key: keys=%v fallbacks=%d ready=%t", tab.keyboardKeys, tab.keyboardAtFallbacks, tab.keyboardAtReady)
	}
}

func TestConnectorTriggerWaitsForDelayedNativeAtWithoutDuplicateInsertion(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.keyboardAtAppearsAfter = 600 * time.Millisecond
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := enterConnectorAtTrigger(ctx, tab, tab); err != nil {
		t.Fatal(err)
	}
	if len(tab.keyboardKeys) != 1 || tab.keyboardAtFallbacks != 0 || tab.keyboardAtDuplicated {
		t.Fatalf("late native @ created an extra trigger: keys=%v fallbacks=%d duplicate=%t", tab.keyboardKeys, tab.keyboardAtFallbacks, tab.keyboardAtDuplicated)
	}
}

func TestConnectorNativeFallbackClearsComposerBeforeInsertingAt(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.keyboardAtDropped = true
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := enterConnectorAtTrigger(ctx, tab, tab); err != nil {
		t.Fatal(err)
	}
	if tab.connectorResetCount != 1 || tab.keyboardAtFallbacks != 1 ||
		strings.Join(tab.keyboardKeys, "|") != "@" || tab.keyboardAtDuplicated {
		t.Fatalf("native fallback bypassed clear-and-verify: resets=%d insert=%d keys=%v duplicate=%t",
			tab.connectorResetCount, tab.keyboardAtFallbacks, tab.keyboardKeys, tab.keyboardAtDuplicated)
	}
}

func TestConnectorNativeFallbackRejectsFailedComposerClear(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.keyboardAtDropped = true
	tab.connectorResetFailAfter = 1
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	err := enterConnectorAtTrigger(ctx, tab, tab)
	if err == nil || !strings.Contains(err.Error(), "clear composer before retry") ||
		tab.connectorResetCount != 1 || tab.keyboardAtFallbacks != 0 {
		t.Fatalf("unverified composer cleanup must prevent a second native @: err=%v resets=%d insert=%d",
			err, tab.connectorResetCount, tab.keyboardAtFallbacks)
	}
}

func TestConnectorMenuTimeoutClearsComposerBeforeRetry(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.attachConnectorCount = 1
	tab.connectorMenuUnavailable = true
	tab.connectorMenuAvailableAfterReset = 3
	ctx, cancel := context.WithTimeout(context.Background(), 2400*time.Millisecond)
	defer cancel()
	err := activateConnectorByMenuAttempts(ctx, tab, testConnectorName, tab, 2)
	if err != nil {
		t.Fatal(err)
	}
	if tab.connectorResetCount != 3 || strings.Join(tab.keyboardKeys, "|") != "@|@" || tab.keyboardAtDuplicated ||
		len(tab.connectorMenuSelections) < 3 {
		t.Fatalf("menu retry must dismiss and clear composer after timeout, then reinsert one @: resets=%d keys=%v duplicate=%t probes=%d",
			tab.connectorResetCount, tab.keyboardKeys, tab.keyboardAtDuplicated, len(tab.connectorMenuSelections))
	}
}

func TestConnectorMenuTimeoutFailsClosedWhenComposerCannotBeCleared(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.connectorMenuUnavailable = true
	tab.connectorResetFailAfter = 2
	ctx, cancel := context.WithTimeout(context.Background(), 1200*time.Millisecond)
	defer cancel()
	err := activateConnectorByMenuAttempts(ctx, tab, testConnectorName, tab, 2)
	if err == nil || !strings.Contains(err.Error(), "clear composer before retry") ||
		tab.connectorResetCount != 2 || strings.Join(tab.keyboardKeys, "|") != "@" {
		t.Fatalf("failed cleanup must not trigger another @: err=%v resets=%d keys=%v", err, tab.connectorResetCount, tab.keyboardKeys)
	}
}

func TestConnectorMenuWaitsForPickerDismissalAndRetainsMention(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.attachConnectorCount = 1
	tab.connectorMenuStaysOpen = true
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	route, diag, err := activateConnectorWithDiagnostics(ctx, tab, testConnectorName)
	if err != nil {
		t.Fatal(err)
	}
	if route != ConnectorRouteMenu || tab.mentionPickerOpen || tab.mentionPickerEscapes != 1 || len(tab.keyboardText) != 0 {
		t.Fatalf("floating plugin selection should dismiss stale menu but keep verified structured mention: route=%s diag=%+v open=%t escapes=%d typed=%v keys=%v selections=%d", route, diag, tab.mentionPickerOpen, tab.mentionPickerEscapes, tab.keyboardText, tab.keyboardKeys, len(tab.connectorMenuSelections))
	}
	// Also cover full submission. The fake driver otherwise has a 20 ms
	// control budget, which intentionally cannot accommodate an 80 ms Escape
	// stabilization delay used only when the portal remains visible.
	tab = readyComposerTurnTab()
	tab.attachConnectorCount = 1
	tab.connectorMenuStaysOpen = true
	driver := testDriver(t, tab)
	driver.controlTimeout = 2 * time.Second
	result, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", WorkspaceID: "ws_test", ConnectorName: testConnectorName, RequireConnector: true})
	if err != nil {
		t.Fatal(err)
	}
	if result.ConnectorRoute != ConnectorRouteMenu || tab.mentionPickerEscapes != 1 || tab.sendCalls != 1 || tab.plainSendCalls != 0 {
		t.Fatalf("stale menu must not force a plain-text fallback: route=%s escapes=%d send=%d plainSend=%d", result.ConnectorRoute, tab.mentionPickerEscapes, tab.sendCalls, tab.plainSendCalls)
	}
}

func TestConnectorMenuRetainsMentionWhenNativeEscapeIsDropped(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.attachConnectorCount = 1
	tab.connectorMenuStaysOpen = true
	tab.mentionPickerNativeEscapeDropped = true
	controlCtx, controlCancel := context.WithTimeout(context.Background(), 3*time.Second)
	routeBeforeSend, diagnostics, activationErr := activateConnectorWithDiagnostics(controlCtx, tab, testConnectorName)
	controlCancel()
	if activationErr != nil || routeBeforeSend != ConnectorRouteMenu {
		t.Fatalf("DOM fallback dismissal did not retain connector token: route=%s diagnostics=%+v err=%v menuOpen=%t domEscapes=%d nativeEscapes=%d", routeBeforeSend, diagnostics, activationErr, tab.mentionPickerOpen, tab.mentionPickerDOMEscapes, tab.mentionPickerEscapes)
	}
	tab = readyComposerTurnTab()
	tab.attachConnectorCount = 1
	tab.connectorMenuStaysOpen = true
	tab.mentionPickerNativeEscapeDropped = true
	driver := testDriver(t, tab)
	driver.controlTimeout = 2 * time.Second
	driver.turnTimeout = 4 * time.Second
	result, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", WorkspaceID: "ws_test", ConnectorName: testConnectorName, RequireConnector: true})
	if err != nil {
		t.Fatal(err)
	}
	if result.ConnectorRoute != ConnectorRouteMenu || tab.mentionPickerOpen || tab.mentionPickerDOMEscapes != 1 || tab.mentionPickerEscapes != 0 || tab.plainSendCalls != 0 || tab.sendCalls != 1 {
		t.Fatalf("DOM Escape must recover an undelivered native key without discarding the plugin token: route=%s open=%t domEscapes=%d nativeEscapes=%d send=%d plainSend=%d", result.ConnectorRoute, tab.mentionPickerOpen, tab.mentionPickerDOMEscapes, tab.mentionPickerEscapes, tab.sendCalls, tab.plainSendCalls)
	}
}

func TestConnectorMenuWaitsForAsynchronouslyLoadedPlugins(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.attachConnectorCount = 1
	// Live ChatGPT showed only the Web-search row at 450ms and the plugins
	// section after 2.3s. Regressions must exceed the old 800ms polling cap.
	tab.connectorMenuLoadAfter = 1100 * time.Millisecond
	driver := testDriver(t, tab)
	driver.controlTimeout = 4 * time.Second
	driver.turnTimeout = 6 * time.Second
	result, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", WorkspaceID: "ws_test", ConnectorName: testConnectorName, RequireConnector: true})
	if err != nil {
		t.Fatal(err)
	}
	if result.ConnectorRoute != ConnectorRouteMenu || strings.Join(tab.keyboardKeys, "|") != "@" || tab.sendCalls != 1 || tab.plainSendCalls != 0 || tab.connectorResetCount != 1 || len(tab.connectorMenuSelections) < 5 {
		t.Fatalf("deferred plugin list should resolve on first floating-menu attempt: route=%s keys=%v menuProbes=%d send=%d plainSend=%d", result.ConnectorRoute, tab.keyboardKeys, len(tab.connectorMenuSelections), tab.sendCalls, tab.plainSendCalls)
	}
}

func TestConnectorMenuPollsForFiveSecondsAndStopsWhenPluginAppears(t *testing.T) {
	if connectorMenuPollTimeout != 5*time.Second || connectorMenuPollInterval != 200*time.Millisecond {
		t.Fatalf("connector popup polling contract changed: timeout=%s interval=%s", connectorMenuPollTimeout, connectorMenuPollInterval)
	}
	tab := readyComposerTurnTab()
	tab.attachConnectorCount = 1
	tab.connectorMenuLoadAfter = 2600 * time.Millisecond
	ctx, cancel := context.WithTimeout(context.Background(), 8*time.Second)
	defer cancel()
	start := time.Now()
	if err := activateConnectorByMenuAttempts(ctx, tab, testConnectorName, tab, 2); err != nil {
		t.Fatal(err)
	}
	if elapsed := time.Since(start); elapsed < 2500*time.Millisecond || elapsed >= connectorMenuPollTimeout {
		t.Fatalf("polling did not stop after the delayed plugin appeared: elapsed=%s", elapsed)
	}
	if tab.connectorResetCount != 1 || len(tab.keyboardKeys) != 1 || len(tab.connectorMenuSelections) < 10 {
		t.Fatalf("plugin appeared within five seconds but the route was retried: resets=%d keys=%v checks=%d",
			tab.connectorResetCount, tab.keyboardKeys, len(tab.connectorMenuSelections))
	}
}

func TestConnectorMenuReservesTimeToClearAfterPollingDeadline(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.connectorMenuUnavailable = true
	ctx, cancel := context.WithTimeout(context.Background(), 1100*time.Millisecond)
	defer cancel()
	err := activateConnectorByMenuAttempts(ctx, tab, testConnectorName, tab, 1)
	if err == nil || !strings.Contains(err.Error(), "did not resolve the configured plugin") {
		t.Fatalf("unavailable menu must fail after a bounded poll: %v", err)
	}
	if tab.connectorResetCount != 2 || strings.Join(tab.keyboardKeys, "|") != "@" || tab.keyboardAtReady {
		t.Fatalf("timeout must clear composer before returning: resets=%d keys=%v ready=%t",
			tab.connectorResetCount, tab.keyboardKeys, tab.keyboardAtReady)
	}
}

func TestConnectorMenuRecoversWhenNativeAtKeyEventIsDropped(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.attachConnectorCount = 1
	tab.keyboardAtDropped = true
	driver := testDriver(t, tab)
	driver.controlTimeout = 2 * time.Second
	driver.turnTimeout = 4 * time.Second
	result, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", WorkspaceID: "ws_test", ConnectorName: testConnectorName, RequireConnector: true})
	if err != nil {
		t.Fatal(err)
	}
	if result.ConnectorRoute != ConnectorRouteMenu || tab.keyboardAtFallbacks != 1 || len(tab.keyboardText) != 0 || tab.plainSendCalls != 0 || tab.sendCalls != 1 {
		t.Fatalf("missing native @ key event should recover through InsertText without plaintext route: route=%s insertAt=%d typed=%v send=%d plainSend=%d", result.ConnectorRoute, tab.keyboardAtFallbacks, tab.keyboardText, tab.sendCalls, tab.plainSendCalls)
	}
}

func TestNativePlainPromptClosesMentionPickerBeforeIntegrityProof(t *testing.T) {
	tab := newDriverFakeTab()
	tab.plainNativeEnabled = true
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	const connector = "MCP NAME WITH SPACE"
	const prompt = "Line one\nLine two\nLine three"
	got, err := attachPlainPrompt(ctx, tab, prompt, connector)
	if err != nil {
		t.Fatal(err)
	}
	want := connectorRoutePrefix(connector) + prompt
	if got.Text != want || got.ConnectorCount != 0 || tab.mentionPickerOpen || tab.mentionPickerEscapes != 1 || tab.plainAttachCalls != 1 {
		t.Fatalf("native plain prefix menu safety: got=%+v open=%t escapes=%d attach=%d", got, tab.mentionPickerOpen, tab.mentionPickerEscapes, tab.plainAttachCalls)
	}
}

func TestNativePlainPromptChunksPreserveLongUnicodeText(t *testing.T) {
	tab := newDriverFakeTab()
	tab.plainNativeEnabled = true
	full := "@" + strings.Repeat("học", 1200)
	if err := insertPlainTextChunks(context.Background(), tab, full); err != nil {
		t.Fatal(err)
	}
	if len(tab.plainNativeChunks) < 2 || tab.plainNativeText != full {
		t.Fatalf("unicode prompt was not preserved across bounded native chunks: chunks=%d got_bytes=%d want_bytes=%d", len(tab.plainNativeChunks), len(tab.plainNativeText), len(full))
	}
	for _, chunk := range tab.plainNativeChunks {
		if len(chunk) > 3072 || !utf8.ValidString(chunk) {
			t.Fatalf("native input chunk splits a rune or exceeds transport limit: bytes=%d", len(chunk))
		}
	}
}

func TestNativeConnectorUsesRequestedConfigNameNotFallback(t *testing.T) {
	const configured = "Another Internal App"
	tab := readyComposerTurnTab()
	tab.attachConnectorCount = 1
	driver := testDriver(t, tab)
	if _, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", WorkspaceID: "ws_test", ConnectorName: configured, RequireConnector: true}); err != nil {
		t.Fatal(err)
	}
	if len(tab.keyboardText) != 0 || len(tab.connectorMenuSelections) != 1 || !strings.Contains(tab.connectorMenuSelections[0], jsString(configured)) || tab.attachCalls != 1 || tab.sendCalls != 1 {
		t.Fatalf("driver ignored configured connector: selections=%v attach=%d send=%d", len(tab.connectorMenuSelections), tab.attachCalls, tab.sendCalls)
	}
}

func TestConnectorTypedSpaceFallbackAfterPickerMiss(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.attachConnectorCount = 1
	tab.connectorMenuUnavailable = true
	driver := testDriver(t, tab)
	driver.controlTimeout = 2 * time.Second
	driver.turnTimeout = 3 * time.Second
	result, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", WorkspaceID: "ws_test", ConnectorName: testConnectorName, RequireConnector: true})
	if err != nil {
		t.Fatal(err)
	}
	if result.ConnectorRoute != ConnectorRouteTyped || strings.Join(tab.keyboardKeys, "|") != "@|@|@| " || len(tab.keyboardText) != 1 || tab.keyboardText[0] != testConnectorName || tab.plainAttachCalls != 0 || tab.plainSendCalls != 0 || tab.sendCalls != 1 {
		t.Fatalf("typed connector fallback order incorrect: route=%s keys=%v text=%v plainAttach=%d plainSend=%d structuredSend=%d", result.ConnectorRoute, tab.keyboardKeys, tab.keyboardText, tab.plainAttachCalls, tab.plainSendCalls, tab.sendCalls)
	}
}

func TestTypedFallbackDismissesStaleFloatingPluginMenu(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.attachConnectorCount = 1
	tab.connectorMenuUnavailable = true
	tab.connectorMenuLeavesOverlayOnMiss = true
	tab.connectorTypedVerified = true
	driver := testDriver(t, tab)
	driver.controlTimeout = 5 * time.Second
	driver.turnTimeout = 8 * time.Second
	result, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", WorkspaceID: "ws_test", ConnectorName: testConnectorName, RequireConnector: true})
	if err != nil {
		t.Fatal(err)
	}
	if result.ConnectorRoute != ConnectorRouteTyped || tab.mentionPickerOpen || tab.mentionPickerEscapes < 1 || tab.plainSendCalls != 0 || tab.sendCalls != 1 {
		t.Fatalf("stale floating plugin menu must be dismissed before typed fallback: route=%s open=%t escapes=%d send=%d plainSend=%d", result.ConnectorRoute, tab.mentionPickerOpen, tab.mentionPickerEscapes, tab.sendCalls, tab.plainSendCalls)
	}
}

func TestConnectorPlainTextLastResortKeepsExactPrefix(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.attachConnectorCount = 0
	tab.connectorMenuUnavailable = true
	tab.plainAttachText = connectorRoutePrefix(testConnectorName) + "task"
	driver := testDriver(t, tab)
	result, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", WorkspaceID: "ws_test", ConnectorName: testConnectorName, RequireConnector: true})
	if err != nil {
		t.Fatal(err)
	}
	if result.ConnectorRoute != ConnectorRoutePlainText || result.Connector != testConnectorName || tab.plainAttachCalls != 1 || tab.plainSendCalls != 1 || tab.attachCalls != 0 || tab.sendCalls != 0 {
		t.Fatalf("plain route did not use isolated attachment and Send: route=%s attach=%d plainAttach=%d send=%d plainSend=%d", result.ConnectorRoute, tab.attachCalls, tab.plainAttachCalls, tab.sendCalls, tab.plainSendCalls)
	}
	if !strings.Contains(tab.plainSendExpression, jsString(tab.plainAttachText)) || connectorRouteResultText(result) == result.Text {
		t.Fatalf("plain route did not verify prompt or announce unverified activation")
	}
}

func TestConnectorMenuAttachmentFailureDoesNotTryAnotherRoute(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.attachConnectorCount = 1
	tab.attachTextResponses = []string{"corrupted structured body", "task"}
	driver := testDriver(t, tab)
	driver.controlTimeout = 2 * time.Second
	driver.turnTimeout = 3 * time.Second
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", WorkspaceID: "ws_test", ConnectorName: testConnectorName, RequireConnector: true})
	if !IsDriverErrorCode(err, ErrorUIContract) || tab.attachCalls != 1 || tab.plainAttachCalls != 0 || tab.plainSendCalls != 0 || tab.sendCalls != 0 || len(tab.keyboardText) != 0 {
		t.Fatalf("once the menu mention is selected, corrupt prompt must stop instead of trying typed/plain: err=%v structuredAttach=%d plainAttach=%d structuredSend=%d plainSend=%d typed=%v", err, tab.attachCalls, tab.plainAttachCalls, tab.sendCalls, tab.plainSendCalls, tab.keyboardText)
	}
}

func TestConnectorMenuAttachmentFailureNeverRewritesComposerAsPlaintext(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.attachConnectorCount = 1
	tab.attachTextResponses = []string{"corrupted menu body", "corrupted typed body"}
	tab.plainAttachText = connectorRoutePrefix(testConnectorName) + "task"
	driver := testDriver(t, tab)
	driver.controlTimeout = 2 * time.Second
	driver.turnTimeout = 3 * time.Second
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", WorkspaceID: "ws_test", ConnectorName: testConnectorName, RequireConnector: true})
	if !IsDriverErrorCode(err, ErrorUIContract) || tab.attachCalls != 1 || tab.plainAttachCalls != 0 || tab.sendCalls != 0 || tab.plainSendCalls != 0 {
		t.Fatalf("selected plugin must never be replaced with a plain prompt following attach failure: err=%v structuredAttach=%d plainAttach=%d structuredSend=%d plainSend=%d", err, tab.attachCalls, tab.plainAttachCalls, tab.sendCalls, tab.plainSendCalls)
	}
}

func TestConnectorTypedAttachmentFailureDoesNotTryPlainRoute(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.attachConnectorCount = 1
	tab.connectorMenuUnavailable = true
	tab.attachTextResponses = []string{"corrupted typed body"}
	tab.plainAttachText = "also corrupted"
	driver := testDriver(t, tab)
	driver.controlTimeout = 2 * time.Second
	driver.turnTimeout = 3 * time.Second
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", WorkspaceID: "ws_test", ConnectorName: testConnectorName, RequireConnector: true})
	if !IsDriverErrorCode(err, ErrorUIContract) || tab.attachCalls != 1 || tab.sendCalls != 0 || tab.plainSendCalls != 0 || tab.plainAttachCalls != 0 {
		t.Fatalf("typed mention is a complete route; attachment failure must stop: err=%v structuredAttach=%d structuredSend=%d plainSend=%d plainAttach=%d", err, tab.attachCalls, tab.sendCalls, tab.plainSendCalls, tab.plainAttachCalls)
	}
}

func TestPlainTextConnectorFallbackRejectsPromptMutation(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.attachConnectorCount = 0
	tab.plainAttachText = "other text"
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", WorkspaceID: "ws_test", ConnectorName: testConnectorName, RequireConnector: true})
	if !IsDriverErrorCode(err, ErrorUIContract) || tab.plainSendCalls != 0 || tab.sendCalls != 0 {
		t.Fatalf("modified plain fallback must not send: err=%v plainSend=%d structuredSend=%d", err, tab.plainSendCalls, tab.sendCalls)
	}
}

func TestManagedTurnMissingConnectorNameFailsBeforeNavigation(t *testing.T) {
	tab := readyComposerTurnTab()
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", WorkspaceID: "ws_test", RequireConnector: true})
	if !IsDriverErrorCode(err, ErrorConnectorMismatch) || len(tab.navigations) != 0 || tab.attachCalls != 0 || tab.sendCalls != 0 {
		t.Fatalf("missing configured connector must fail closed: err=%v nav=%v attach=%d send=%d", err, tab.navigations, tab.attachCalls, tab.sendCalls)
	}
}

func TestConnectorRetriesOnceBeforeAllowingSubmission(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.attachConnectorCount = 1
	tab.connectorProbeFailures = 14
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Second)
	defer cancel()
	if _, err := activateConnector(ctx, tab, "Internal Connector"); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(tab.keyboardKeys, "|"); got != "@|@" {
		t.Fatalf("connector retry did not perform exactly two native attempts: %q", got)
	}
	if len(tab.keyboardText) != 0 || len(tab.connectorMenuSelections) != 2 || !strings.Contains(tab.connectorMenuSelections[0], jsString("Internal Connector")) || !strings.Contains(tab.connectorMenuSelections[1], jsString("Internal Connector")) {
		t.Fatalf("connector retry changed requested name: selections=%d", len(tab.connectorMenuSelections))
	}
}

func TestManagedKeyboardIsPrimedBeforeChatGPTNavigation(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.attachConnectorCount = 1
	driver := testDriver(t, tab)
	if _, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", WorkspaceID: "ws_test", ConnectorName: testConnectorName, RequireConnector: true}); err != nil {
		t.Fatal(err)
	}
	if tab.primeCalls != 1 || len(tab.navigations) != 1 || tab.attachCalls != 1 || tab.sendCalls != 1 {
		t.Fatalf("unexpected native keyboard readiness sequence: prime=%d navigations=%v attach=%d send=%d", tab.primeCalls, tab.navigations, tab.attachCalls, tab.sendCalls)
	}
	prime := primeBrowserKeyboardExpression()
	for _, required := range []string{"location.href!=='about:blank'", "editor.focus()", "document.activeElement===editor"} {
		if !strings.Contains(prime, required) {
			t.Fatalf("blank-tab keyboard prime missing %q", required)
		}
	}
}

func TestUnprimedKeyboardAllowsPlainFallbackButNotInvalidPrompt(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.primeErr = errors.New("blank tab input could not be focused")
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", WorkspaceID: "ws_test", ConnectorName: testConnectorName, RequireConnector: true})
	if !IsDriverErrorCode(err, ErrorUIContract) || tab.primeCalls != 2 || len(tab.navigations) != 2 || tab.navigations[0] != "about:blank" || tab.navigations[1] != TemporaryChatURL || tab.plainAttachCalls != 1 || tab.plainSendCalls != 0 || tab.sendCalls != 0 {
		t.Fatalf("native prime failure must allow fallback but reject invalid plain composer: err=%v prime=%d nav=%v plainAttach=%d plainSend=%d send=%d", err, tab.primeCalls, tab.navigations, tab.plainAttachCalls, tab.plainSendCalls, tab.sendCalls)
	}
}

func TestTransientManagedKeyboardPrimeRecoversBeforeSending(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.primeFailures = 1
	tab.attachConnectorCount = 1
	driver := testDriver(t, tab)
	if _, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", WorkspaceID: "ws_test", ConnectorName: testConnectorName, RequireConnector: true}); err != nil {
		t.Fatal(err)
	}
	if tab.primeCalls != 2 || len(tab.navigations) != 2 || tab.navigations[0] != "about:blank" || tab.navigations[1] != TemporaryChatURL || tab.attachCalls != 1 || tab.sendCalls != 1 {
		t.Fatalf("keyboard prime reset did not precede actual ChatGPT route: prime=%d nav=%v attach=%d send=%d", tab.primeCalls, tab.navigations, tab.attachCalls, tab.sendCalls)
	}
}

func TestUnfocusedComposerReceivesNativeKeyboardActivationBeforeConnector(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.composerFocused = false
	tab.attachConnectorCount = 1
	driver := testDriver(t, tab)
	if _, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", WorkspaceID: "ws_test", ConnectorName: testConnectorName, RequireConnector: true}); err != nil {
		t.Fatal(err)
	}
	if got := strings.Join(tab.keyboardKeys, "|"); got != "ArrowLeft|@" {
		t.Fatalf("unfocused composer must use a non-text focus key before the single connector trigger: %q", got)
	}
	if tab.attachCalls != 1 || tab.sendCalls != 1 {
		t.Fatalf("keyboard focus activation duplicated or lost prompt: attach=%d send=%d", tab.attachCalls, tab.sendCalls)
	}
}

func TestNativeConnectorFailurePreventsPromptAndSend(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.attachConnectorCount = 1
	tab.keyboardErr = errors.New("browser native input failed")
	driver := testDriver(t, tab)
	_, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", WorkspaceID: "ws_test", ConnectorName: testConnectorName, RequireConnector: true})
	if !IsDriverErrorCode(err, ErrorUIContract) || tab.attachCalls != 0 || tab.sendCalls != 0 || tab.plainSendCalls != 0 {
		t.Fatalf("native failure must fall back but reject corrupt plain prompt: err=%v attach=%d send=%d plainSend=%d", err, tab.attachCalls, tab.sendCalls, tab.plainSendCalls)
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
