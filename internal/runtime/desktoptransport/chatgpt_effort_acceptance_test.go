package desktoptransport

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/integrations/browser"
	"go.mewis.me/codemcp/internal/integrations/chatgptweb"
	"go.mewis.me/codemcp/internal/runtime/desktopprotocol"
)

// These protocol-roundtrip fixtures exercise the same Go DOM driver through
// the managed Desktop child WebSurface callback boundary. A real Windows
// WebView2 host still needs separate on-device acceptance.
type desktopEffortScenario struct {
	paid           bool
	thinkDisabled  bool
	optionalError  bool
	focusBlocked   bool
	popoverStuck   bool
	modelMismatch  bool
	badConnector   bool
	corruptPrompt  bool
	noSendProof    bool
	cancelOnProbe  bool
	authExpired    bool
	composerCount  int
	requestModel   string
	prompt         string
	wantSliderTick string
	wantThinkOn    bool
	followUp       bool
}

type desktopEffortRecorder struct {
	mu sync.Mutex

	sendCount     int
	attached      int
	controls      int
	slider        int
	sliderCurrent int
	arrowKeys     []string
	think         int
	recoveries    int
	focusChecks   int
	lastThinkCode string
	observations  int
}

func runDesktopEffortProtocol(t *testing.T, scenario desktopEffortScenario) (chatgptweb.TurnResult, *desktopEffortRecorder, error) {
	t.Helper()
	manager, agents := testManagedAgentManager(t, 1)
	recorder := &desktopEffortRecorder{}
	model := 0
	think := 0
	if scenario.paid {
		model = 1
	} else {
		think = 1
	}
	composerCount := scenario.composerCount
	if composerCount == 0 {
		composerCount = 1
	}
	var callback *fakeWebSurfaceCaller
	var cancelTurn context.CancelFunc
	callback = &fakeWebSurfaceCaller{}
	callback.handler = func(ctx context.Context, session desktopprotocol.SessionID, name string, payload json.RawMessage) (json.RawMessage, error) {
		switch name {
		case SurfaceCreateCallback:
			return json.Marshal(SurfaceCreateResponse{Created: true})
		case SurfaceKeyCallback:
			var request SurfaceKeyRequest
			if err := json.Unmarshal(payload, &request); err != nil {
				return nil, err
			}
			recorder.mu.Lock()
			if request.Key == "ArrowRight" || request.Key == "ArrowLeft" {
				recorder.arrowKeys = append(recorder.arrowKeys, request.Key)
				if request.Key == "ArrowRight" {
					recorder.sliderCurrent++
				} else {
					recorder.sliderCurrent--
				}
			}
			recorder.mu.Unlock()
			return json.RawMessage("{}"), nil
		case SurfaceNavigateCallback, SurfaceCloseCallback, SurfaceInsertTextCallback:
			return json.RawMessage("{}"), nil
		case SurfaceEvaluateCallback:
			var request SurfaceEvaluateRequest
			if err := json.Unmarshal(payload, &request); err != nil {
				return nil, err
			}
			if len(request.Expression) > MaxWebSurfaceExpressionBytes {
				return nil, errors.New("desktop expression exceeded the native transport cap")
			}
			recorder.mu.Lock()
			defer recorder.mu.Unlock()
			var value json.RawMessage
			switch {
			case strings.Contains(request.Expression, "/*codemcp:auth*/"):
				value = json.RawMessage(`{"origin_ok":true,"temporary_chat":true,"authenticated":true,"composer":true}`)
			case strings.Contains(request.Expression, "/*codemcp:onboarding*/"):
				value = json.RawMessage(`{"pending":false,"clicked":false}`)
			case strings.Contains(request.Expression, "/*codemcp:keyboard-prime*/"):
				value = json.RawMessage(`{"ready":true}`)
			case strings.Contains(request.Expression, "/*codemcp:focus-status*/"):
				value = json.RawMessage(`{"focused":true}`)
			case strings.Contains(request.Expression, "/*codemcp:connector-reset*/"):
				value = json.RawMessage(`{"ready":true}`)
			case strings.Contains(request.Expression, "/*codemcp:native-text-status*/"):
				value = json.RawMessage(`{"ready":true}`)
			case strings.Contains(request.Expression, "/*codemcp:connector-probe*/"):
				value, _ = json.Marshal(map[string]bool{"confirmed": !scenario.badConnector})
			case strings.Contains(request.Expression, "/*codemcp:popover-status*/"):
				value = json.RawMessage(`{"open":false}`)
			case strings.Contains(request.Expression, "/*codemcp:surface*/"):
				origin := "https://chatgpt.com"
				if scenario.authExpired {
					origin = "https://auth.openai.com"
				}
				turns, assistants, generating := 0, 0, false
				answer, completed := "", false
				if recorder.sendCount > 0 {
					turns, assistants = recorder.sendCount, recorder.sendCount
					if !scenario.noSendProof && recorder.observations < 1 {
						generating = true
					} else if !scenario.noSendProof {
						answer, completed = "accepted final answer", true
					}
					recorder.observations++
				}
				if scenario.noSendProof {
					turns, assistants = 0, 0
				}
				value, _ = json.Marshal(map[string]any{
					"origin": origin, "path": "/", "temporary_chat": true,
					"composer_count": composerCount, "send_visible": true, "send_enabled": true,
					"user_turns": turns, "assistant_turns": assistants, "generating": generating,
					"latest_assistant_text": answer, "completion_action_visible": completed,
				})
			case strings.Contains(request.Expression, "/*codemcp:control-probe*/"):
				if scenario.cancelOnProbe && cancelTurn != nil {
					cancelTurn()
				}
				value, _ = json.Marshal(map[string]any{
					"origin": "https://chatgpt.com", "composer_count": composerCount,
					"model_control_count": model, "think_control_count": think,
				})
			case strings.Contains(request.Expression, "/*codemcp:controls*/"):
				recorder.controls++
				value, _ = json.Marshal(map[string]any{"model_verified": !scenario.modelMismatch})
			case strings.Contains(request.Expression, "/*codemcp:prefer-chat-mode*/"):
				value = json.RawMessage(`{"verified":true}`)
			case strings.Contains(request.Expression, "/*codemcp:paid-slider-inspect*/"):
				if scenario.optionalError {
					return nil, errors.New("optional effort slider changed")
				}
				value, _ = json.Marshal(map[string]any{"available": true, "minimum": "0", "maximum": "2", "step": "1", "current": strconv.Itoa(recorder.sliderCurrent)})
			case strings.Contains(request.Expression, "/*codemcp:selected-effort-inspect*/"):
				value = json.RawMessage(`{"verified":false}`)
			case strings.Contains(request.Expression, "/*codemcp:paid-slider-focus*/"):
				recorder.slider++
				value, _ = json.Marshal(map[string]any{"focused": true, "minimum": "0", "maximum": "2", "current": strconv.Itoa(recorder.sliderCurrent)})
			case strings.Contains(request.Expression, "/*codemcp:free-think*/"):
				recorder.think++
				recorder.lastThinkCode = request.Expression
				if scenario.optionalError {
					return nil, errors.New("optional Think UI changed")
				}
				if scenario.thinkDisabled {
					value = json.RawMessage(`{"verified":false,"reason":"disabled"}`)
				} else {
					value = json.RawMessage(`{"verified":true,"reason":"verified"}`)
				}
			case strings.Contains(request.Expression, "/*codemcp:popover-recovery*/"):
				recorder.recoveries++
				value, _ = json.Marshal(map[string]any{"closed": !scenario.popoverStuck})
			case strings.Contains(request.Expression, "/*codemcp:composer-focus*/"):
				recorder.focusChecks++
				value, _ = json.Marshal(map[string]any{"focused": !scenario.focusBlocked})
			case strings.Contains(request.Expression, "/*codemcp:connector-menu-select*/"):
				value, _ = json.Marshal(map[string]any{"ready": true, "clicked": !scenario.badConnector, "matches": 1, "available_items": 1})
			case strings.Contains(request.Expression, "/*codemcp:mention-picker-status*/"):
				value = json.RawMessage(`{"open":false}`)
			case strings.Contains(request.Expression, "/*codemcp:verify-plain*/"):
				recorder.attached++
				prompt := scenario.prompt
				if recorder.sendCount > 0 {
					prompt = "follow up"
				}
				text := "@Fixture Connector " + prompt
				if scenario.corruptPrompt {
					text = "tampered native plain fallback prompt"
				}
				value, _ = json.Marshal(map[string]any{"text": text, "connector_count": 0})
			case strings.Contains(request.Expression, "/*codemcp:attach-plain*/"):
				recorder.attached++
				prompt := scenario.prompt
				if recorder.sendCount > 0 {
					prompt = "follow up"
				}
				text := "@Fixture Connector " + prompt
				if scenario.corruptPrompt {
					text = "tampered plain fallback prompt"
				}
				value, _ = json.Marshal(map[string]any{"text": text, "connector_count": 0})
			case strings.Contains(request.Expression, "/*codemcp:send-plain*/"):
				recorder.sendCount++
				recorder.observations = 0
				value = json.RawMessage(`{"activated":true}`)
			case strings.Contains(request.Expression, "/*codemcp:attach*/"):
				recorder.attached++
				prompt := scenario.prompt
				if recorder.sendCount > 0 {
					prompt = "follow up"
				}
				if scenario.corruptPrompt {
					prompt = "tampered prompt"
				}
				count := 1
				if scenario.badConnector {
					count = 0
				}
				value, _ = json.Marshal(map[string]any{"text": prompt, "connector_count": count})
			case strings.Contains(request.Expression, "/*codemcp:send*/"):
				recorder.sendCount++
				recorder.observations = 0
				value = json.RawMessage(`{"activated":true}`)
			default:
				return nil, errors.New("unknown native WebSurface evaluation")
			}
			return json.Marshal(SurfaceEvaluateResponse{Value: value})
		default:
			return nil, errors.New("unexpected Desktop WebSurface callback")
		}
	}
	bridge := newWebSurfaceBridge(manager, NewAgentSurfaceRegistry(), callback)
	t.Cleanup(func() { bridge.Close(); bridge.associations.Close() })
	bridge.registerHost(testWebSurfaceSession(2))
	lease, err := bridge.Acquire(t.Context(), string(agents[0].ID))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = bridge.Release(context.Background(), lease.AgentID) })
	tab, ok := bridge.Tab(lease.AgentID)
	if !ok {
		t.Fatal("managed child WebSurface lease did not bind")
	}
	var browserTab browser.BrowserTab = tab
	driver, err := chatgptweb.NewDriver(browserTab, chatgptweb.DriverOptions{
		SurfaceTimeout: 85 * time.Millisecond, ControlTimeout: 40 * time.Millisecond,
		SubmitTimeout: 30 * time.Millisecond, TurnTimeout: 350 * time.Millisecond,
		CompletionProofTimeout: 10 * time.Millisecond, StableFinalFor: 3 * time.Millisecond,
		PollInterval: time.Millisecond, CloseTimeout: 40 * time.Millisecond,
	})
	if err != nil {
		t.Fatal(err)
	}
	request := chatgptweb.TurnRequest{
		Prompt: scenario.prompt, Model: scenario.requestModel,
		WorkspaceID: "ws_surface", ConnectorName: "Fixture Connector", RequireConnector: true,
	}
	turnCtx, cancel := context.WithCancel(t.Context())
	cancelTurn = cancel
	defer cancel()
	result, err := driver.Start(turnCtx, request)
	if err == nil && scenario.followUp {
		result, err = driver.FollowUp(t.Context(), "follow up")
	}
	return result, recorder, err
}

func TestManagedDesktopAdaptiveEffortProtocolRoundTrip(t *testing.T) {
	for _, scenario := range []struct {
		name                                           string
		input                                          desktopEffortScenario
		wantSliderCalls, wantThinkCalls, wantSendCount int
	}{
		{"paid audit medium", desktopEffortScenario{paid: true, prompt: "Audit the runtime", wantSliderTick: "1"}, 1, 0, 1},
		{"paid architecture high", desktopEffortScenario{paid: true, prompt: "Migrate an entire distributed architecture", wantSliderTick: "2"}, 2, 0, 1},
		{"paid explicit model", desktopEffortScenario{paid: true, prompt: "Audit the runtime", requestModel: "GPT-6", wantSliderTick: "1"}, 1, 0, 1},
		{"Free simple Think on", desktopEffortScenario{prompt: "What is Go?", wantThinkOn: true}, 0, 1, 1},
		{"Free audit Think on", desktopEffortScenario{prompt: "Audit the runtime", wantThinkOn: true}, 0, 1, 1},
		{"follow up retains paid controls", desktopEffortScenario{paid: true, prompt: "Audit the runtime", followUp: true, wantSliderTick: "1"}, 1, 0, 2},
		{"follow up retains Free Think", desktopEffortScenario{prompt: "Audit the runtime", followUp: true, wantThinkOn: true}, 0, 1, 2},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			result, rec, err := runDesktopEffortProtocol(t, scenario.input)
			if err != nil || result.State != chatgptweb.TurnFinal || result.Text != "accepted final answer" {
				t.Fatalf("managed native callback turn failed: result=%+v err=%v", result, err)
			}
			if rec.slider != scenario.wantSliderCalls ||
				rec.think != scenario.wantThinkCalls || rec.sendCount != scenario.wantSendCount ||
				rec.attached != scenario.wantSendCount || rec.recoveries == 0 || rec.focusChecks == 0 {
				t.Fatalf("unexpected native callback order: %+v", rec)
			}
			if scenario.input.wantSliderTick != "" &&
				strconv.Itoa(rec.sliderCurrent) != scenario.input.wantSliderTick {
				t.Fatalf("wrong verified paid slider tick: %d arrows=%v", rec.sliderCurrent, rec.arrowKeys)
			}
			if scenario.wantThinkCalls > 0 {
				want := "const desired=false;"
				if scenario.input.wantThinkOn {
					want = "const desired=true;"
				}
				if !strings.Contains(rec.lastThinkCode, want) {
					t.Fatalf("Free Think intent did not contain %q", want)
				}
			}
		})
	}
}

func TestManagedDesktopAdaptiveEffortNeverBypassesHardGates(t *testing.T) {
	for _, tc := range []struct {
		name       string
		input      desktopEffortScenario
		want       chatgptweb.ErrorCode
		wantAttach int
		wantSend   int
	}{
		{"model mismatch", desktopEffortScenario{paid: true, prompt: "task", requestModel: "unavailable", modelMismatch: true}, chatgptweb.ErrorModelMismatch, 0, 0},
		{"paid control drift blocks managed prompt", desktopEffortScenario{paid: true, prompt: "task", optionalError: true}, chatgptweb.ErrorUIContract, 0, 0},
		{"Free disabled Think blocks managed prompt", desktopEffortScenario{prompt: "task", thinkDisabled: true}, chatgptweb.ErrorUIContract, 0, 0},
		{"Free optional Think drift blocks managed prompt", desktopEffortScenario{prompt: "task", optionalError: true}, chatgptweb.ErrorUIContract, 0, 0},
		{"popup cannot close after optional failure", desktopEffortScenario{paid: true, prompt: "task", optionalError: true, popoverStuck: true}, chatgptweb.ErrorUIContract, 0, 0},
		{"focus cannot be verified", desktopEffortScenario{prompt: "task", focusBlocked: true}, chatgptweb.ErrorUIContract, 0, 0},
		{"composer ambiguous", desktopEffortScenario{prompt: "task", composerCount: 2}, chatgptweb.ErrorUIContract, 0, 0},
		{"unauthorized redirect", desktopEffortScenario{prompt: "task", authExpired: true}, chatgptweb.ErrorAuthentication, 0, 0},
		{"prompt corruption stops active route", desktopEffortScenario{prompt: "task", corruptPrompt: true}, chatgptweb.ErrorUIContract, 1, 0},
		{"submission not proven", desktopEffortScenario{prompt: "task", noSendProof: true}, chatgptweb.ErrorSubmissionAmbiguous, 1, 1},
		{"cancellation during optional discovery", desktopEffortScenario{prompt: "task", cancelOnProbe: true}, chatgptweb.ErrorCancelled, 0, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, rec, err := runDesktopEffortProtocol(t, tc.input)
			if !chatgptweb.IsDriverErrorCode(err, tc.want) || rec.attached != tc.wantAttach || rec.sendCount != tc.wantSend {
				t.Fatalf("strict safety boundary failed: error=%v attach=%d send=%d", err, rec.attached, rec.sendCount)
			}
		})
	}
}

func TestManagedDesktopConnectorPlainTextLastResort(t *testing.T) {
	result, recorder, err := runDesktopEffortProtocol(t, desktopEffortScenario{prompt: "task", badConnector: true})
	if err != nil {
		t.Fatalf("configured connector must fall back to plain-text route when structured mention is unavailable: %v", err)
	}
	if result.ConnectorRoute != chatgptweb.ConnectorRoutePlainText || result.Connector != "Fixture Connector" || recorder.attached != 1 || recorder.sendCount != 1 || result.Text == "" {
		t.Fatalf("Desktop plain fallback was not sent and accounted for: route=%s name=%q attach=%d send=%d text-empty=%t", result.ConnectorRoute, result.Connector, recorder.attached, recorder.sendCount, result.Text == "")
	}
}
