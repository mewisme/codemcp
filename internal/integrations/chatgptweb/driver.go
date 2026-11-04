package chatgptweb

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/integrations/browser"
)

const (
	DefaultSurfaceTimeout         = 30 * time.Second
	DefaultControlTimeout         = 15 * time.Second
	DefaultSubmitTimeout          = 20 * time.Second
	DefaultTurnTimeout            = 30 * time.Minute
	DefaultCompletionProofTimeout = 60 * time.Second
	DefaultStableFinalFor         = 1500 * time.Millisecond
	DefaultTitleStableFor         = 1200 * time.Millisecond
	DefaultDriverPollInterval     = uiPollLifecycleInterval
	DefaultDriverCloseTimeout     = 3 * time.Second
)

type DriverOptions struct {
	AuthProbe              AuthProbe
	MaxPromptBytes         int
	SurfaceTimeout         time.Duration
	ControlTimeout         time.Duration
	SubmitTimeout          time.Duration
	TurnTimeout            time.Duration
	CompletionProofTimeout time.Duration
	StableFinalFor         time.Duration
	TitleStableFor         time.Duration
	PollInterval           time.Duration
	CloseTimeout           time.Duration
}

// TurnLiveness contains provider-observed status, never answer text, DOM
// content, request arguments, or credentials.
type TurnLiveness struct {
	Busy       bool
	Progressed bool
}

type Driver struct {
	tab                    browser.BrowserTab
	auth                   AuthProbe
	maxPromptBytes         int
	surfaceTimeout         time.Duration
	controlTimeout         time.Duration
	submitTimeout          time.Duration
	turnTimeout            time.Duration
	completionProofTimeout time.Duration
	stableFinalFor         time.Duration
	titleStableFor         time.Duration
	pollInterval           time.Duration
	closeTimeout           time.Duration

	opMu              sync.Mutex
	mu                sync.Mutex
	started           bool
	closed            bool
	turnCancel        context.CancelFunc
	request           TurnRequest
	state             TurnState
	effortIntent      EffortIntent
	optionalControls  optionalControlDiagnostic
	livenessObserver  func(TurnLiveness)
	titleObserver     func(string)
	reasoningObserver func(string)
}

type reasoningTracker struct {
	baseline domSnapshot
	path     string
	lastKey  string
	lastText string
	fenced   bool
	emit     func(string)
}

func (tracker *reasoningTracker) observe(snapshot domSnapshot) {
	if tracker == nil || tracker.emit == nil || tracker.fenced {
		return
	}
	if snapshot.Origin != "https://chatgpt.com" || snapshot.Path == "" {
		tracker.fenced = true
		return
	}
	if snapshot.Path != tracker.path {
		if tracker.path != "/" || !strings.HasPrefix(snapshot.Path, "/c/") {
			tracker.fenced = true
			return
		}
		tracker.path = snapshot.Path
	}
	if snapshot.UserTurns <= tracker.baseline.UserTurns || snapshot.AssistantTurns <= tracker.baseline.AssistantTurns || snapshot.ToolActive {
		return
	}
	key := snapshot.LatestAssistantReasoningTurnKey
	if key == "" || key != snapshot.LatestAssistantTurnKey {
		return
	}
	text := normalizePrompt(snapshot.LatestAssistantReasoningText)
	if text == "" || text == normalizePrompt(snapshot.LatestAssistantText) || key == tracker.lastKey && text == tracker.lastText {
		return
	}
	if tracker.lastKey != "" && key != tracker.lastKey {
		tracker.fenced = true
		return
	}
	newText := text
	if strings.HasPrefix(text, tracker.lastText) {
		newText = strings.TrimSpace(strings.TrimPrefix(text, tracker.lastText))
	}
	tracker.lastKey, tracker.lastText = key, text
	for newText != "" {
		end := min(len(newText), managedagent.MaxReasoningContentBytes)
		for end > 0 && !utf8.ValidString(newText[:end]) {
			end--
		}
		if end == 0 {
			return
		}
		chunk := strings.TrimSpace(newText[:end])
		if chunk != "" {
			tracker.emit(chunk)
		}
		newText = strings.TrimSpace(newText[end:])
	}
}

// Title observations are made only after the initial prompt was accepted.
// Multiple page-title changes may occur; every distinct stable candidate
// replaces the previous metadata value, including a later generated title.
type titleTracker struct {
	initial   string
	candidate string
	since     time.Time
	published string
	stableFor time.Duration
	emit      func(string)
}

func (tracker *titleTracker) observe(snapshot domSnapshot, now time.Time) {
	if tracker == nil || tracker.emit == nil || snapshot.Origin != "https://chatgpt.com" {
		return
	}
	title := strings.TrimSpace(snapshot.Title)
	plain := strings.ToLower(title)
	for _, suffix := range []string{" - chatgpt", " | chatgpt", " — chatgpt"} {
		plain = strings.TrimSuffix(plain, suffix)
	}
	plain = strings.TrimSpace(plain)
	if title == "" || title == tracker.initial ||
		plain == "chatgpt" || plain == "new chat" || plain == "temporary chat" {
		tracker.candidate = ""
		return
	}
	if title != tracker.candidate {
		tracker.candidate = title
		tracker.since = now
		return
	}
	if title != tracker.published && now.Sub(tracker.since) >= tracker.stableFor {
		tracker.published = title
		tracker.emit(title)
	}
}

// SetTitleObserver receives untrusted page-title text for the first turn.
// The managed backend binds it to the already-authenticated agent attempt.
func (driver *Driver) SetTitleObserver(observer func(string)) {
	if driver == nil {
		return
	}
	driver.mu.Lock()
	driver.titleObserver = observer
	driver.mu.Unlock()
}

// SetLivenessObserver is installed by the managed backend before a turn
// starts. Observations are derived from verified ChatGPT DOM state only.
func (driver *Driver) SetLivenessObserver(observer func(TurnLiveness)) {
	if driver == nil {
		return
	}
	driver.mu.Lock()
	driver.livenessObserver = observer
	driver.mu.Unlock()
}

// SetReasoningObserver receives only visible, untrusted ChatGPT thinking UI text.
func (driver *Driver) SetReasoningObserver(observer func(string)) {
	if driver == nil {
		return
	}
	driver.mu.Lock()
	driver.reasoningObserver = observer
	driver.mu.Unlock()
}

func (driver *Driver) observeLiveness(current, previous domSnapshot) {
	driver.mu.Lock()
	observer := driver.livenessObserver
	driver.mu.Unlock()
	if observer == nil {
		return
	}
	busy := current.Generating || current.ToolActive
	observer(TurnLiveness{
		Busy: busy,
		Progressed: busy && (current.AssistantTurns > previous.AssistantTurns ||
			current.LatestAssistantText != previous.LatestAssistantText ||
			current.LatestAssistantReasoningText != previous.LatestAssistantReasoningText ||
			current.ToolActive != previous.ToolActive),
	})
}

func NewDriver(tab browser.BrowserTab, options DriverOptions) (*Driver, error) {
	if tab == nil {
		return nil, errors.New("ChatGPT Web driver requires a browser tab")
	}
	if options.AuthProbe == nil {
		options.AuthProbe = DOMAuthProbe{}
	}
	if options.MaxPromptBytes == 0 {
		options.MaxPromptBytes = DefaultMaxPromptBytes
	}
	if options.MaxPromptBytes < 1 {
		return nil, errors.New("ChatGPT Web prompt byte limit must be positive")
	}
	if options.SurfaceTimeout == 0 {
		options.SurfaceTimeout = DefaultSurfaceTimeout
	}
	if options.ControlTimeout == 0 {
		options.ControlTimeout = DefaultControlTimeout
	}
	if options.SubmitTimeout == 0 {
		options.SubmitTimeout = DefaultSubmitTimeout
	}
	if options.TurnTimeout == 0 {
		options.TurnTimeout = DefaultTurnTimeout
	}
	if options.CompletionProofTimeout == 0 {
		options.CompletionProofTimeout = DefaultCompletionProofTimeout
	}
	if options.StableFinalFor == 0 {
		options.StableFinalFor = DefaultStableFinalFor
	}
	if options.TitleStableFor == 0 {
		options.TitleStableFor = DefaultTitleStableFor
	}
	if options.PollInterval == 0 {
		options.PollInterval = DefaultDriverPollInterval
	}
	if options.CloseTimeout == 0 {
		options.CloseTimeout = DefaultDriverCloseTimeout
	}
	for name, value := range map[string]time.Duration{"surface timeout": options.SurfaceTimeout, "control timeout": options.ControlTimeout, "submit timeout": options.SubmitTimeout, "turn timeout": options.TurnTimeout, "completion proof timeout": options.CompletionProofTimeout, "stable final duration": options.StableFinalFor, "title stable duration": options.TitleStableFor, "poll interval": options.PollInterval, "close timeout": options.CloseTimeout} {
		if value <= 0 {
			return nil, fmt.Errorf("ChatGPT Web %s must be positive", name)
		}
	}
	return &Driver{tab: tab, auth: options.AuthProbe, maxPromptBytes: options.MaxPromptBytes, surfaceTimeout: options.SurfaceTimeout, controlTimeout: options.ControlTimeout, submitTimeout: options.SubmitTimeout, turnTimeout: options.TurnTimeout, completionProofTimeout: options.CompletionProofTimeout, stableFinalFor: options.StableFinalFor, titleStableFor: options.TitleStableFor, pollInterval: options.PollInterval, closeTimeout: options.CloseTimeout, state: TurnPreparing}, nil
}

func (driver *Driver) Start(ctx context.Context, request TurnRequest) (TurnResult, error) {
	if driver == nil {
		return TurnResult{}, errors.New("ChatGPT Web driver is unavailable")
	}
	driver.opMu.Lock()
	defer driver.opMu.Unlock()
	if err := driver.ensureOpen(); err != nil {
		return TurnResult{}, err
	}
	driver.mu.Lock()
	if driver.started {
		driver.mu.Unlock()
		return TurnResult{}, errors.New("ChatGPT Web driver already started")
	}
	driver.mu.Unlock()
	request, prompt, err := driver.normalizeInitialRequest(request)
	if err != nil {
		return TurnResult{}, err
	}
	// Resolve from the original task only. The composed prompt may contain
	// bootstrap instructions and connector routing that are not task intent.
	effort, err := resolveEffortIntent(request.Prompt, request.Effort)
	if err != nil {
		return TurnResult{}, err
	}
	turnCtx, cancel := context.WithCancel(nonNilContext(ctx))
	driver.setTurnCancel(cancel)
	defer driver.clearTurnCancel(cancel)
	defer cancel()
	if request.RequireConnector {
		primeCtx, primeCancel := context.WithTimeout(turnCtx, driver.controlTimeout)
		// Native keyboard is preferred for the two structured-mention routes;
		// an unavailable keyboard must not prevent the explicit plain-text route.
		_ = primeBrowserKeyboard(primeCtx, driver.tab)
		primeCancel()
	}
	if err := driver.tab.Navigate(turnCtx, TemporaryChatURL); err != nil {
		return TurnResult{}, driverError(ErrorUIContract, "open Temporary Chat", "could not open the exact Temporary Chat surface", err)
	}
	if err := driver.waitFreshSurface(turnCtx); err != nil {
		return TurnResult{}, err
	}
	request.Bootstrap = ""
	request.Prompt = ""
	driver.mu.Lock()
	driver.request = request
	driver.effortIntent = effort
	driver.started = true
	driver.mu.Unlock()
	return driver.runTurn(turnCtx, request, prompt, true)
}

func (driver *Driver) FollowUp(ctx context.Context, prompt string) (TurnResult, error) {
	if driver == nil {
		return TurnResult{}, errors.New("ChatGPT Web driver is unavailable")
	}
	driver.opMu.Lock()
	defer driver.opMu.Unlock()
	if err := driver.ensureOpen(); err != nil {
		return TurnResult{}, err
	}
	driver.mu.Lock()
	started := driver.started
	request := driver.request
	state := driver.state
	driver.mu.Unlock()
	if !started {
		return TurnResult{}, errors.New("ChatGPT Web driver has not started")
	}
	if state != TurnFinal {
		return TurnResult{}, fmt.Errorf("ChatGPT Web follow-up requires an idle final turn, current state is %s", state)
	}
	prompt = normalizePrompt(prompt)
	if prompt == "" {
		return TurnResult{}, errors.New("ChatGPT Web follow-up prompt is required")
	}
	routedPrompt := prompt
	if request.RequireConnector {
		for _, name := range connectorCandidates(request) {
			candidate := connectorRoutePrefix(name) + prompt
			if len(candidate) > len(routedPrompt) {
				routedPrompt = candidate
			}
		}
	}
	if len([]byte(routedPrompt)) > driver.maxPromptBytes {
		return TurnResult{}, fmt.Errorf("ChatGPT Web follow-up exceeds %d bytes", driver.maxPromptBytes)
	}
	turnCtx, cancel := context.WithCancel(nonNilContext(ctx))
	driver.setTurnCancel(cancel)
	defer driver.clearTurnCancel(cancel)
	defer cancel()
	if err := driver.assertRetainedSurface(turnCtx); err != nil {
		return TurnResult{}, err
	}
	return driver.runTurn(turnCtx, request, prompt, false)
}

func (driver *Driver) Cancel(ctx context.Context) error {
	if driver == nil {
		return nil
	}
	driver.mu.Lock()
	if driver.closed {
		driver.mu.Unlock()
		return nil
	}
	driver.closed = true
	cancel := driver.turnCancel
	driver.state = TurnCancelled
	driver.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	closeCtx, closeCancel := context.WithTimeout(nonNilContext(ctx), driver.closeTimeout)
	defer closeCancel()
	_, _ = stopTurn(closeCtx, driver.tab)
	if err := driver.tab.Close(closeCtx); err != nil && !errors.Is(err, context.Canceled) {
		return err
	}
	return nil
}

func (driver *Driver) State() TurnState {
	if driver == nil {
		return TurnCancelled
	}
	driver.mu.Lock()
	defer driver.mu.Unlock()
	return driver.state
}

func (driver *Driver) runTurn(ctx context.Context, request TurnRequest, prompt string, initial bool) (result TurnResult, turnErr error) {
	defer func() {
		if turnErr == nil || !request.RequireConnector || ctx.Err() != nil {
			return
		}
		if trace := driver.captureConnectorTrace(ctx, connectorCandidates(request)); trace != nil {
			turnErr = fmt.Errorf("%w; active subagent surface trace: %s", turnErr, trace.Summary())
		}
	}()
	turnCtx, cancel := context.WithTimeout(ctx, driver.turnTimeout)
	defer cancel()
	baseline, err := driver.inspectHealthy(turnCtx, "preflight")
	if err != nil {
		return TurnResult{}, err
	}
	if baseline.Generating {
		return TurnResult{}, uiContractError("preflight", "previous ChatGPT turn is still generating")
	}
	if baseline.ComposerCount != 1 {
		return TurnResult{}, uiContractError("preflight", "expected exactly one visible composer, found %d", baseline.ComposerCount)
	}
	var titles *titleTracker
	if initial {
		driver.mu.Lock()
		observer := driver.titleObserver
		driver.mu.Unlock()
		titles = &titleTracker{initial: strings.TrimSpace(baseline.Title), stableFor: driver.titleStableFor, emit: observer}
	}
	driver.mu.Lock()
	reasoningObserver := driver.reasoningObserver
	driver.mu.Unlock()
	reasoning := &reasoningTracker{baseline: baseline, path: baseline.Path, emit: reasoningObserver}

	driver.setState(TurnPreparing)
	if err := driver.prepareControlsAndComposer(turnCtx, request, initial); err != nil {
		return TurnResult{}, err
	}

	connector := ""
	route := ConnectorRouteNone
	var routeDiagnostics ConnectorRouteDiagnostics
	if request.RequireConnector {
		selected, preparedRoute, diagnostics, prepareErr := driver.prepareConnectorCandidates(turnCtx, connectorCandidates(request), prompt)
		if prepareErr != nil {
			return TurnResult{}, prepareErr
		}
		connector = selected
		route, routeDiagnostics = preparedRoute, diagnostics
	} else if err := driver.attachAndVerifyPrompt(turnCtx, prompt, "", ConnectorRouteNone); err != nil {
		return TurnResult{}, err
	}

	driver.setState(TurnSubmitting)
	sendCtx, sendCancel := context.WithTimeout(turnCtx, driver.submitTimeout)
	var activation sendResult
	var sendErr error
	if route == ConnectorRoutePlainText {
		activation, sendErr = activatePlainSend(sendCtx, driver.tab, connector, prompt)
	} else {
		activation, sendErr = activateSend(sendCtx, driver.tab, connector, prompt)
	}
	sendCancel()
	if sendErr != nil {
		return TurnResult{}, driverError(ErrorSubmissionAmbiguous, "submit", "Send could not be activated safely; the prompt will not be resent", sendErr)
	}
	if !activation.Activated {
		return TurnResult{}, driverError(ErrorSubmissionAmbiguous, "submit", "Send activation was not proven; the prompt will not be resent", nil)
	}

	if err := driver.waitSubmissionAccepted(turnCtx, baseline, titles, reasoning); err != nil {
		return TurnResult{}, err
	}
	result, err = driver.waitFinal(turnCtx, baseline, titles, reasoning)
	if err != nil {
		return TurnResult{}, err
	}
	// Canonical final-turn proof runs before this optional capture. Failed or
	// unverified interception always returns the existing plaintext result.
	// agent_complete(result_markdown) is the only authoritative Markdown
	// source. The final assistant DOM is the literal plaintext fallback;
	// never activate the site's Copy button or access clipboard here.
	result.Model = strings.TrimSpace(request.Model)
	result.Connector = connector
	result.ConnectorRoute = route
	result.ConnectorRouteDiagnostics = routeDiagnostics
	return result, nil
}

// Each route is a complete, single composer preparation. Once a structured
// mention is selected, its prompt is appended and verified immediately; an
// attachment failure is terminal rather than rewriting that composer using
// the next connector route. A fallback is attempted only when the preceding
// *activation* failed before prompt insertion.
func (driver *Driver) prepareConnectorPrompt(ctx context.Context, connector, prompt string) (ConnectorRoute, ConnectorRouteDiagnostics, error) {
	_, route, diagnostics, err := driver.prepareConnectorCandidates(ctx, []string{connector}, prompt)
	return route, diagnostics, err
}

func (driver *Driver) prepareConnectorCandidates(ctx context.Context, connectors []string, prompt string) (string, ConnectorRoute, ConnectorRouteDiagnostics, error) {
	var diagnostics ConnectorRouteDiagnostics
	if len(connectors) == 0 || connectors[0] == "" {
		return "", ConnectorRouteNone, diagnostics, driverError(ErrorConnectorMismatch, "connector", "configured connector name is required", nil)
	}
	if keyboard, ok := driver.tab.(browser.KeyboardInputTab); ok {
		menuBudget := driver.controlTimeout * time.Duration(len(connectors))
		if menuBudget <= 0 {
			menuBudget = driver.controlTimeout
		}
		menuCtx, stopMenu := context.WithTimeout(ctx, menuBudget)
		connector := connectors[0]
		var menuErr error
		if len(connectors) == 1 {
			menuErr = activateConnectorByMenu(menuCtx, driver.tab, connector, keyboard)
		} else {
			connector, menuErr = activateConnectorByMenuCandidates(menuCtx, driver.tab, connectors, keyboard)
		}
		stopMenu()
		if menuErr == nil {
			if err := driver.attachAndVerifyPrompt(ctx, prompt, connector, ConnectorRouteMenu); err != nil {
				return "", ConnectorRouteNone, diagnostics, err
			}
			return connector, ConnectorRouteMenu, diagnostics, nil
		}
		diagnostics.Menu = connectorFailureCategory(menuErr)
		diagnostics.MenuTrace = driver.captureConnectorTrace(ctx, connectors)
		if err := ctx.Err(); err != nil {
			return "", ConnectorRouteNone, diagnostics, err
		}

		typedBudget := driver.controlTimeout * 2 / 3 * time.Duration(len(connectors))
		if typedBudget <= 0 {
			typedBudget = driver.controlTimeout
		}
		typedCtx, stopTyped := context.WithTimeout(ctx, typedBudget)
		var typedErr error
		for index, connector := range connectors {
			if err := typedCtx.Err(); err != nil {
				typedErr = err
				break
			}
			remaining := time.Until(deadlineOr(typedCtx, time.Now().Add(typedBudget)))
			attemptCtx, cancel := context.WithTimeout(typedCtx, remaining/time.Duration(len(connectors)-index))
			typedErr = activateConnectorByTyping(attemptCtx, driver.tab, connector, keyboard)
			cancel()
			if typedErr == nil {
				if err := driver.attachAndVerifyPrompt(ctx, prompt, connector, ConnectorRouteTyped); err != nil {
					stopTyped()
					return "", ConnectorRouteNone, diagnostics, err
				}
				stopTyped()
				return connector, ConnectorRouteTyped, diagnostics, nil
			}
		}
		stopTyped()
		diagnostics.Typed = connectorFailureCategory(typedErr)
		diagnostics.TypedTrace = driver.captureConnectorTrace(ctx, connectors)
		if err := ctx.Err(); err != nil {
			return "", ConnectorRouteNone, diagnostics, err
		}
	} else {
		diagnostics.Menu, diagnostics.Typed = "native_keyboard_unavailable", "native_keyboard_unavailable"
	}
	connector := connectors[0]
	if err := driver.attachAndVerifyPrompt(ctx, prompt, connector, ConnectorRoutePlainText); err != nil {
		return "", ConnectorRouteNone, diagnostics, err
	}
	return connector, ConnectorRoutePlainText, diagnostics, nil
}

func (driver *Driver) captureConnectorTrace(ctx context.Context, connectors []string) *ConnectorSurfaceTrace {
	traceCtx, cancel := context.WithTimeout(ctx, 600*time.Millisecond)
	defer cancel()
	trace, err := driver.TraceConnectorSurface(traceCtx, connectors)
	if err != nil {
		return nil
	}
	return &trace
}

// attachAndVerifyPrompt is the pre-Send boundary for one prepared route.
// Never switch routes after this function has attempted an insertion.
func (driver *Driver) attachAndVerifyPrompt(ctx context.Context, prompt, connector string, route ConnectorRoute) error {
	attachCtx, attachCancel := context.WithTimeout(ctx, driver.controlTimeout)
	defer attachCancel()
	var attached promptAttachResult
	var err error
	if route == ConnectorRoutePlainText {
		attached, err = attachPlainPrompt(attachCtx, driver.tab, prompt, connector)
	} else {
		attached, err = attachPrompt(attachCtx, driver.tab, prompt, connector)
	}
	if err != nil {
		return driverError(ErrorUIContract, "composer", "prompt could not be attached without altering connector state", err)
	}
	if connector != "" && route != ConnectorRoutePlainText && attached.ConnectorCount != 1 {
		return driverError(ErrorConnectorMismatch, "connector", "structured connector mention was not retained before submission", nil)
	}
	if route == ConnectorRoutePlainText && attached.ConnectorCount != 0 {
		return driverError(ErrorConnectorMismatch, "connector", "plain-text fallback unexpectedly contained a structured connector token", nil)
	}
	expected := prompt
	if route == ConnectorRoutePlainText {
		expected = connectorRoutePrefix(connector) + prompt
	}
	actualNormalized, expectedNormalized := normalizePromptForIntegrity(attached.Text), normalizePromptForIntegrity(expected)
	if actualNormalized != expectedNormalized {
		return uiContractError("composer", "prompt body changed before submission (route=%s, actual_bytes=%d, expected_bytes=%d, prefix_match=%t, suffix_match=%t, connector_tokens=%d)", route, len(actualNormalized), len(expectedNormalized), strings.HasPrefix(actualNormalized, expectedNormalized), strings.HasSuffix(actualNormalized, expectedNormalized), attached.ConnectorCount)
	}
	return nil
}

func (driver *Driver) waitSubmissionAccepted(ctx context.Context, baseline domSnapshot, titles *titleTracker, reasoning *reasoningTracker) error {
	deadline := time.NewTimer(driver.submitTimeout)
	defer deadline.Stop()
	ticker := time.NewTicker(driver.pollInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return driver.contextTurnError("submit", ctx.Err())
		case <-driver.tab.Done():
			return driverError(ErrorUpstream, "submit", "browser tab closed before submission acceptance was proven", driver.tab.Err())
		case <-deadline.C:
			return driverError(ErrorSubmissionAmbiguous, "submit", "Send was activated but acceptance could not be proven; the prompt will not be resent", nil)
		case <-ticker.C:
			snapshot, err := driver.inspectHealthy(ctx, "submit")
			if err != nil {
				return err
			}
			driver.observeLiveness(snapshot, baseline)
			if snapshot.UserTurns > baseline.UserTurns || snapshot.AssistantTurns > baseline.AssistantTurns || snapshot.Generating {
				reasoning.observe(snapshot)
				titles.observe(snapshot, time.Now())
				driver.setState(TurnGenerating)
				return nil
			}
		}
	}
}

func (driver *Driver) waitFinal(ctx context.Context, baseline domSnapshot, titles *titleTracker, reasoning *reasoningTracker) (TurnResult, error) {
	ticker := time.NewTicker(driver.pollInterval)
	defer ticker.Stop()
	stableText := ""
	stableKey := ""
	var stableSince time.Time
	var unprovenSince time.Time
	var emptySince time.Time
	var missingSince time.Time
	toolObserved := false
	previous := baseline
	for {
		select {
		case <-ctx.Done():
			return TurnResult{}, driver.contextTurnError("turn", ctx.Err())
		case <-driver.tab.Done():
			return TurnResult{}, driverError(ErrorUpstream, "turn", "browser tab closed before a stable final response", driver.tab.Err())
		case <-ticker.C:
			snapshot, err := driver.inspectHealthy(ctx, "turn")
			if err != nil {
				return TurnResult{}, err
			}
			driver.observeLiveness(snapshot, previous)
			titles.observe(snapshot, time.Now())
			previous = snapshot
			if snapshot.AssistantTurns < baseline.AssistantTurns {
				return TurnResult{}, uiContractError("turn", "assistant turn count moved backwards")
			}
			reasoning.observe(snapshot)
			if snapshot.ToolActive {
				toolObserved = true
				driver.setState(TurnTool)
			} else if snapshot.Generating {
				driver.setState(TurnGenerating)
			}
			text := normalizePrompt(snapshot.LatestAssistantText)
			candidate := snapshot.AssistantTurns > baseline.AssistantTurns && text != "" && !snapshot.Generating && !snapshot.ToolActive
			if snapshot.AssistantTurns <= baseline.AssistantTurns && !snapshot.Generating && !snapshot.ToolActive {
				if missingSince.IsZero() {
					missingSince = time.Now()
				}
				if time.Since(missingSince) >= driver.completionProofTimeout {
					return TurnResult{}, driverError(ErrorCompletionAmbiguous, "turn", "submission was accepted but no new assistant turn could be proven", nil)
				}
			} else {
				missingSince = time.Time{}
			}
			if snapshot.AssistantTurns > baseline.AssistantTurns && text == "" && !snapshot.Generating && !snapshot.ToolActive && snapshot.CompletionActionVisible {
				if emptySince.IsZero() {
					emptySince = time.Now()
				}
				if time.Since(emptySince) >= driver.completionProofTimeout {
					return TurnResult{}, driverError(ErrorCompletionAmbiguous, "turn", "completed-turn evidence exposed no stable final answer projection; the ChatGPT DOM may have changed", nil)
				}
			} else {
				emptySince = time.Time{}
			}
			if candidate && snapshot.CompletionActionVisible {
				unprovenSince = time.Time{}
				if text != stableText || snapshot.LatestAssistantTurnKey != stableKey {
					stableText = text
					stableKey = snapshot.LatestAssistantTurnKey
					stableSince = time.Now()
				} else if !stableSince.IsZero() && time.Since(stableSince) >= driver.stableFinalFor {
					driver.setState(TurnFinal)
					return TurnResult{
						State: TurnFinal, Text: text, ToolObserved: toolObserved,
					}, nil
				}
				continue
			}
			stableText = ""
			stableKey = ""
			stableSince = time.Time{}
			if candidate && !snapshot.CompletionActionVisible {
				if unprovenSince.IsZero() {
					unprovenSince = time.Now()
				}
				if time.Since(unprovenSince) >= driver.completionProofTimeout {
					return TurnResult{}, driverError(ErrorCompletionAmbiguous, "turn", "ChatGPT stopped generating but did not expose completed-turn evidence", nil)
				}
			} else {
				unprovenSince = time.Time{}
			}
		}
	}
}

func (driver *Driver) waitFreshSurface(ctx context.Context) error {
	probeCtx, cancel := context.WithTimeout(ctx, driver.surfaceTimeout)
	defer cancel()
	ticker := time.NewTicker(driver.pollInterval)
	defer ticker.Stop()
	var lastAuthErr, lastDOMErr error
	seenChatGPT := false
	onboardingClicked := false
	// WebView2 may acknowledge Navigate while its newly created child still
	// remains at about:blank. Reissue the same exact URL once if the blank
	// document persists OR if its JavaScript execution context never becomes
	// evaluable. WebView2 can reject every evaluation while navigating.
	// Never navigate again after observing ChatGPT (or a foreign origin),
	// and never attach or submit anything on an unverified page.
	blankRecoveryDelay := min(5*time.Second, driver.surfaceTimeout/3)
	// A stalled native Evaluate must not consume the entire readiness window:
	// leave time for the single bounded navigation retry and verification.
	observationTimeout := max(driver.pollInterval, min(3*time.Second, driver.surfaceTimeout/4))
	var blankSince time.Time
	blankRecoveryAttempted := false
	for {
		// Desktop WebView2 navigation is asynchronous. A newly created surface
		// still evaluates against about:blank (origin "null") until the
		// navigation commits. Never treat that transient origin as a login
		// redirect, or attempt to attach a prompt before the page is ready.
		observeCtx, stopObservation := context.WithTimeout(probeCtx, observationTimeout)
		snapshot, domErr := inspectDOM(observeCtx, driver.tab)
		stopObservation()
		if domErr == nil {
			if !seenChatGPT && (snapshot.Origin == "null" || snapshot.Origin == "") {
				if blankSince.IsZero() {
					blankSince = time.Now()
				}
			} else {
				blankSince = time.Time{}
			}
			if snapshot.Origin != "" && snapshot.Origin != "null" && snapshot.Origin != "https://chatgpt.com" {
				return driverError(ErrorAuthentication, "Temporary Chat", "ChatGPT redirected away from the authenticated application", nil)
			}
			if snapshot.Origin == "https://chatgpt.com" {
				seenChatGPT = true
				if snapshot.SessionExpired {
					return driverError(ErrorAuthentication, "Temporary Chat", "ChatGPT session expired; run cm integration chatgpt-web login", nil)
				}
				if snapshot.RateLimited {
					return driverError(ErrorRateLimited, "Temporary Chat", "ChatGPT is rate limited", nil)
				}
				if snapshot.TemporaryChat && snapshot.ComposerCount == 1 && (snapshot.UserTurns != 0 || snapshot.AssistantTurns != 0) {
					return uiContractError("Temporary Chat", "fresh Temporary Chat unexpectedly contained existing conversation turns")
				}
				if snapshot.TemporaryChat {
					status, err := dismissTemporaryChatOnboarding(probeCtx, driver.tab, !onboardingClicked)
					if err != nil {
						// A React transition can replace the execution context. Retry
						// within surfaceTimeout rather than bypassing dialog safety.
						// Once a click might have happened, never repeat it: the
						// evaluation result could have been lost after Continue.
						onboardingClicked = true
						lastDOMErr = err
					} else {
						onboardingClicked = onboardingClicked || status.Clicked
						if status.Pending {
							lastDOMErr = errors.New("temporary chat onboarding remained visible")
						} else if snapshot.ComposerCount == 1 {
							lastDOMErr = nil
							evidence, authErr := driver.auth.Probe(probeCtx, driver.tab)
							lastAuthErr = authErr
							if authErr == nil && evidence.Ready() {
								return nil
							}
						}
					}
				}
			}
		} else {
			lastDOMErr = domErr
			if !seenChatGPT && blankSince.IsZero() {
				blankSince = time.Now()
			}
		}
		if !seenChatGPT && !blankSince.IsZero() && !blankRecoveryAttempted &&
			time.Since(blankSince) >= blankRecoveryDelay {
			// Bounded native retry is safe even if JS evaluation never returned:
			// no prompt can be submitted until the exact page is verified.
			// Mark before dispatch so callback errors cannot cause a loop.
			blankRecoveryAttempted = true
			if err := driver.tab.Navigate(probeCtx, TemporaryChatURL); err != nil {
				lastDOMErr = fmt.Errorf("retry Temporary Chat navigation: %w", err)
			}
		}
		select {
		case <-probeCtx.Done():
			if lastAuthErr != nil {
				return driverError(ErrorAuthentication, "Temporary Chat", "server-authenticated composer could not be verified", lastAuthErr)
			}
			if !seenChatGPT {
				if lastDOMErr != nil {
					return driverError(ErrorUIContract, "Temporary Chat", "WebView never reached the ChatGPT page after a bounded navigation retry", lastDOMErr)
				}
				return uiContractError("Temporary Chat", "WebView navigation remained blank after retry; verify ChatGPT connectivity and try again")
			}
			return driverError(ErrorUIContract, "Temporary Chat", "exact Temporary Chat state and one visible composer could not be proven", lastDOMErr)
		case <-driver.tab.Done():
			return driverError(ErrorUpstream, "Temporary Chat", "browser tab closed during setup", driver.tab.Err())
		case <-ticker.C:
		}
	}
}

func (driver *Driver) assertRetainedSurface(ctx context.Context) error {
	snapshot, err := driver.inspectHealthy(ctx, "follow-up")
	if err != nil {
		return err
	}
	if snapshot.Origin != "https://chatgpt.com" {
		return driverError(ErrorAuthentication, "follow-up", "ChatGPT conversation left the authenticated application", nil)
	}
	if snapshot.ComposerCount != 1 {
		return uiContractError("follow-up", "expected exactly one visible composer, found %d", snapshot.ComposerCount)
	}
	if snapshot.Generating {
		return uiContractError("follow-up", "cannot send while the previous turn is still generating")
	}
	return nil
}

func (driver *Driver) inspectHealthy(ctx context.Context, op string) (domSnapshot, error) {
	observeCtx, cancel := context.WithTimeout(ctx, driver.controlTimeout)
	defer cancel()
	snapshot, err := inspectDOM(observeCtx, driver.tab)
	if err != nil {
		return domSnapshot{}, driverError(ErrorUIContract, op, "ChatGPT DOM observation failed", err)
	}
	if snapshot.SessionExpired {
		return domSnapshot{}, driverError(ErrorAuthentication, op, "ChatGPT session expired; run cm integration chatgpt-web login", nil)
	}
	if snapshot.RateLimited {
		return domSnapshot{}, driverError(ErrorRateLimited, op, "ChatGPT rate limit is active; retry later", nil)
	}
	if snapshot.UpstreamError {
		return domSnapshot{}, driverError(ErrorUpstream, op, "ChatGPT displayed a terminal response error", nil)
	}
	if snapshot.Origin != "" && snapshot.Origin != "https://chatgpt.com" {
		return domSnapshot{}, driverError(ErrorAuthentication, op, "ChatGPT redirected away from chatgpt.com", nil)
	}
	return snapshot, nil
}

func (driver *Driver) normalizeInitialRequest(request TurnRequest) (TurnRequest, string, error) {
	request.Prompt = normalizePrompt(request.Prompt)
	request.Bootstrap = normalizePrompt(request.Bootstrap)
	request.Model = strings.TrimSpace(request.Model)
	request.ConnectorName = strings.TrimSpace(request.ConnectorName)
	for index := range request.ConnectorNames {
		request.ConnectorNames[index] = strings.TrimSpace(request.ConnectorNames[index])
	}
	request.WorkspaceID = strings.TrimSpace(request.WorkspaceID)
	if request.RequireConnector {
		connectors := connectorCandidates(request)
		if len(connectors) == 0 {
			return TurnRequest{}, "", driverError(ErrorConnectorMismatch, "connector", "configured connector name is required for managed connector context", nil)
		}
		for _, connector := range connectors {
			if connector == "" {
				return TurnRequest{}, "", driverError(ErrorConnectorMismatch, "connector", "configured connector name is empty", nil)
			}
		}
		if request.WorkspaceID == "" {
			return TurnRequest{}, "", driverError(ErrorConnectorMismatch, "connector", "workspace ID is required for managed connector context", nil)
		}
	}
	if request.Prompt == "" {
		return TurnRequest{}, "", errors.New("ChatGPT Web task prompt is required")
	}
	prompt := request.Prompt
	if request.Bootstrap != "" {
		prompt = request.Bootstrap + "\n\n" + request.Prompt
	}
	routedPrompt := prompt
	if request.RequireConnector {
		for _, name := range connectorCandidates(request) {
			candidate := connectorRoutePrefix(name) + prompt
			if len(candidate) > len(routedPrompt) {
				routedPrompt = candidate
			}
		}
	}
	if len([]byte(routedPrompt)) > driver.maxPromptBytes {
		return TurnRequest{}, "", fmt.Errorf("ChatGPT Web composed prompt exceeds %d bytes", driver.maxPromptBytes)
	}
	return request, prompt, nil
}

func connectorCandidates(request TurnRequest) []string {
	if len(request.ConnectorNames) > 0 {
		return request.ConnectorNames
	}
	if request.ConnectorName != "" {
		return []string{request.ConnectorName}
	}
	return nil
}

func normalizePromptForIntegrity(value string) string {
	return normalizePrompt(strings.ReplaceAll(value, "\u00a0", " "))
}

func (driver *Driver) contextTurnError(op string, err error) error {
	if errors.Is(err, context.Canceled) {
		return driverError(ErrorCancelled, op, "turn cancelled", err)
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return driverError(ErrorCompletionAmbiguous, op, "bounded ChatGPT turn deadline expired before stable completion", err)
	}
	return err
}

func (driver *Driver) ensureOpen() error {
	driver.mu.Lock()
	defer driver.mu.Unlock()
	if driver.closed {
		return errors.New("ChatGPT Web driver is closed")
	}
	return nil
}
func (driver *Driver) setState(state TurnState) {
	driver.mu.Lock()
	driver.state = state
	driver.mu.Unlock()
}
func (driver *Driver) setTurnCancel(cancel context.CancelFunc) {
	driver.mu.Lock()
	driver.turnCancel = cancel
	driver.mu.Unlock()
}
func (driver *Driver) clearTurnCancel(cancel context.CancelFunc) {
	driver.mu.Lock()
	driver.turnCancel = nil
	driver.mu.Unlock()
}
func nonNilContext(ctx context.Context) context.Context {
	if ctx == nil {
		return context.Background()
	}
	return ctx
}
