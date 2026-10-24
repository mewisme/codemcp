package ponytail

import (
	"strconv"
	"strings"
	"testing"
)

func TestRequestedMode(t *testing.T) {
	cases := map[string]Mode{
		"/ponytail":                        Full,
		"/ponytail default":                Full,
		"/ponytail:ponytail":               Full,
		"/ponytail lite":                   Lite,
		"@ponytail full":                   Full,
		"$ponytail ultra":                  Ultra,
		"/ponytail-review":                 Review,
		"/ponytail:ponytail-review target": Review,
		"/ponytail off":                    Off,
		"stop ponytail":                    Off,
		"normal mode!":                     Off,
	}
	for prompt, expected := range cases {
		value, ok := RequestedMode(prompt)
		if !ok || value != expected {
			t.Fatalf("%q => %q %v, want %q", prompt, value, ok, expected)
		}
	}
	for _, prompt := range []string{"normal user prompt", "add a normal mode toggle", "explain how to stop ponytail later", "/ponytail review"} {
		if value, ok := RequestedMode(prompt); ok {
			t.Fatalf("%q unexpectedly requested %q", prompt, value)
		}
	}
}

func TestOneShotCommandsAreExact(t *testing.T) {
	for _, name := range []string{"review", "audit", "debt", "gain", "help"} {
		for _, prefix := range []string{"/ponytail-", "@ponytail-", "$ponytail-", "/ponytail:ponytail-"} {
			prompt := prefix + name + " check this"
			if got, ok := OneShotCommand(prompt); !ok || got != name {
				t.Fatalf("OneShotCommand(%q) = %q %v, want %q", prompt, got, ok, name)
			}
		}
	}
	for _, prompt := range []string{"please /ponytail-review", "/ponytail-reviewer", "/ponytail-audit, check", "/ponytail review", "/ponytail-helpful"} {
		if got, ok := OneShotCommand(prompt); ok {
			t.Fatalf("OneShotCommand(%q) unexpectedly matched %q", prompt, got)
		}
	}
}

func TestNormalizeModes(t *testing.T) {
	for _, mode := range []Mode{Lite, Full, Ultra} {
		if value, ok := NormalizeRuntimeMode(" " + strings.ToUpper(string(mode)) + " "); !ok || value != mode {
			t.Fatalf("runtime mode %q => %q %v", mode, value, ok)
		}
	}
	for _, mode := range []Mode{Off, Lite, Full, Ultra, Review} {
		if value, ok := NormalizeMode(string(mode)); !ok || value != mode {
			t.Fatalf("mode %q => %q %v", mode, value, ok)
		}
	}
	if _, ok := NormalizeRuntimeMode("review"); ok {
		t.Fatal("review must remain session-only")
	}
}

func TestInstructionsFilterIntensity(t *testing.T) {
	for _, mode := range []Mode{Lite, Full, Ultra} {
		value := Instructions(mode)
		if !strings.HasPrefix(value, "PONYTAIL MODE ACTIVE — level: "+string(mode)) || !strings.Contains(value, "## The smallest complete change") || !strings.Contains(value, "codegraph_explore") {
			t.Fatalf("%s instructions missing header/common rules", mode)
		}
		for _, candidate := range []Mode{Lite, Full, Ultra} {
			row := "| **" + string(candidate) + "** |"
			if candidate == mode {
				if !strings.Contains(value, row) {
					t.Fatalf("%s instructions missing own intensity content", mode)
				}
			} else if strings.Contains(value, row) {
				t.Fatalf("%s instructions retained %s-specific content", mode, candidate)
			}
		}
	}
	if Instructions(Off) != "" {
		t.Fatal("off instructions must be empty")
	}
}

func TestReviewInstructionsAreBuiltIn(t *testing.T) {
	value := Instructions(Review)
	for _, expected := range []string{"PONYTAIL MODE ACTIVE — level: review", "## 4. Output", "What this change does:", "Lean: -<N> lines possible."} {
		if !strings.Contains(value, expected) {
			t.Fatalf("review instructions missing %q", expected)
		}
	}
}

func TestManagerTurnLifecycle(t *testing.T) {
	manager := NewManager(true, Ultra)
	result, err := manager.Turn("ws", "continue", "turn")
	if err != nil || !result.Available || !result.Active || result.Mode != Ultra || !strings.Contains(result.ActiveInstructions, "level: ultra") {
		t.Fatalf("first result=%#v err=%v", result, err)
	}
	result, err = manager.Turn("ws", "continue", "turn")
	if err != nil || result.ActiveInstructions != "" || result.RefreshHint == "" {
		t.Fatalf("second result=%#v err=%v", result, err)
	}
	result, err = manager.Turn("ws", "/ponytail lite", "turn")
	if err != nil || result.Mode != Lite || !strings.Contains(result.ActiveInstructions, "level: lite") {
		t.Fatalf("lite result=%#v err=%v", result, err)
	}
	result, err = manager.Turn("ws", "/ponytail-review src", "turn")
	if err != nil || result.Mode != Review || result.OneShot != "review" || !strings.Contains(result.ActiveInstructions, "## 4. Output") {
		t.Fatalf("review result=%#v err=%v", result, err)
	}
	result, err = manager.Turn("ws", "continue", "turn")
	if err != nil || result.Mode != Lite || result.ActiveInstructions != "" || result.RefreshHint == "" {
		t.Fatalf("review latched=%#v err=%v", result, err)
	}
	result, err = manager.Turn("ws", "stop ponytail", "turn")
	if err != nil || result.Mode != Off || result.Active || result.ActiveInstructions != "" || result.Notice == "" {
		t.Fatalf("off result=%#v err=%v", result, err)
	}
}

func TestManagerScopesStatesByControllerAndWorkspace(t *testing.T) {
	manager := NewManager(true, Full)
	first, err := manager.TurnForController("session-a", "ws-one", "/ponytail ultra", "turn")
	if err != nil || first.Mode != Ultra || first.ActiveInstructions == "" {
		t.Fatalf("first=%#v err=%v", first, err)
	}
	second, err := manager.TurnForController("session-b", "ws-one", "continue", "turn")
	if err != nil || second.Mode != Full || second.ActiveInstructions == "" {
		t.Fatalf("other controller inherited state=%#v err=%v", second, err)
	}
	otherWorkspace, err := manager.TurnForController("session-a", "ws-two", "continue", "turn")
	if err != nil || otherWorkspace.Mode != Full || otherWorkspace.ActiveInstructions == "" {
		t.Fatalf("other workspace inherited state=%#v err=%v", otherWorkspace, err)
	}
	first, err = manager.TurnForController("session-a", "ws-one", "continue", "turn")
	if err != nil || first.Mode != Ultra || first.ActiveInstructions != "" || first.RefreshHint == "" {
		t.Fatalf("first controller state lost=%#v err=%v", first, err)
	}
	first, err = manager.TurnForController("session-a", "ws-one", "/ponytail off", "turn")
	if err != nil || first.Active || first.Notice == "" {
		t.Fatalf("off=%#v err=%v", first, err)
	}
	second, err = manager.TurnForController("session-b", "ws-one", "continue", "turn")
	if err != nil || second.Mode != Full || !second.Active {
		t.Fatalf("off leaked to second controller=%#v err=%v", second, err)
	}
}

func TestManagerStatusIsReadOnlyAndRefreshDelivers(t *testing.T) {
	manager := NewManager(true, Ultra)
	for _, prompt := range []string{"/ponytail off", "/ponytail-review", "/ponytail lite"} {
		status, err := manager.TurnForController("session", "ws", prompt, "status")
		if err != nil || status.Mode != Ultra || status.ActiveInstructions != "" || status.OneShot != "" || status.Notice != "" {
			t.Fatalf("status(%q)=%#v err=%v", prompt, status, err)
		}
	}
	if len(manager.states) != 0 {
		t.Fatalf("status created %d states", len(manager.states))
	}
	first, err := manager.TurnForController("session", "ws", "continue", "turn")
	if err != nil || first.ActiveInstructions == "" {
		t.Fatalf("first delivery=%#v err=%v", first, err)
	}
	status, err := manager.TurnForController("session", "ws", "/ponytail off", "status")
	if err != nil || status.Mode != Ultra || status.ActiveInstructions != "" {
		t.Fatalf("status changed mode=%#v err=%v", status, err)
	}
	refresh, err := manager.TurnForController("session", "ws", "continue", "refresh")
	if err != nil || refresh.Mode != Ultra || refresh.ActiveInstructions == "" {
		t.Fatalf("refresh=%#v err=%v", refresh, err)
	}
}

func TestManagerOneShotsDoNotLatchOrConsumeFirstDelivery(t *testing.T) {
	manager := NewManager(true, Lite)
	for _, command := range []string{"review", "audit", "debt", "gain", "help"} {
		result, err := manager.TurnForController("session", "ws", "/ponytail-"+command+" scope", "turn")
		if err != nil || result.OneShot != command {
			t.Fatalf("one-shot %q result=%#v err=%v", command, result, err)
		}
		if command == "review" && (result.Mode != Review || result.ActiveInstructions == "") {
			t.Fatalf("review instructions=%#v", result)
		}
		if command != "review" && !strings.Contains(result.ActiveInstructions, "PONYTAIL ONE-SHOT") {
			t.Fatalf("one-shot instructions not delivered for %q: %#v", command, result)
		}
	}
	if len(manager.states) != 0 {
		t.Fatalf("one-shot commands persisted state: %#v", manager.states)
	}
	first, err := manager.TurnForController("session", "ws", "continue", "turn")
	if err != nil || first.Mode != Lite || first.ActiveInstructions == "" {
		t.Fatalf("one-shots consumed ordinary instructions=%#v err=%v", first, err)
	}
	changed, err := manager.TurnForController("session", "ws", "/ponytail ultra", "turn")
	if err != nil || changed.Mode != Ultra {
		t.Fatalf("mode change=%#v err=%v", changed, err)
	}
	reset, err := manager.TurnForController("session", "ws", "/ponytail", "turn")
	if err != nil || reset.Mode != Lite || reset.ActiveInstructions == "" {
		t.Fatalf("bare configured default=%#v err=%v", reset, err)
	}
	if _, err := manager.TurnForController("session", "ws", "/ponytail ultra", "turn"); err != nil {
		t.Fatal(err)
	}
	reset, err = manager.TurnForController("session", "ws", "/ponytail default", "turn")
	if err != nil || reset.Mode != Lite || reset.ActiveInstructions == "" {
		t.Fatalf("explicit configured default=%#v err=%v", reset, err)
	}
	manager.SetDefaults(true, Full)
	reset, err = manager.TurnForController("session", "ws", "continue", "turn")
	if err != nil || reset.Mode != Full || reset.ActiveInstructions == "" {
		t.Fatalf("reloaded configured default=%#v err=%v", reset, err)
	}
}

func TestManagerReviewDoesNotEnableDisabledDefault(t *testing.T) {
	manager := NewManager(false, Full)
	review, err := manager.TurnForController("session", "ws", "/ponytail-review target", "turn")
	if err != nil || review.Mode != Review || !review.Active || review.ActiveInstructions == "" {
		t.Fatalf("review=%#v err=%v", review, err)
	}
	status, err := manager.TurnForController("session", "ws", "continue", "status")
	if err != nil || status.Mode != Off || status.Active || status.ActiveInstructions != "" {
		t.Fatalf("review changed inactive default=%#v err=%v", status, err)
	}
	ordinary, err := manager.TurnForController("session", "ws", "continue", "turn")
	if err != nil || ordinary.Active || ordinary.Mode != Off || ordinary.ActiveInstructions != "" {
		t.Fatalf("review latched to disabled mode=%#v err=%v", ordinary, err)
	}
}

func TestDefaultAssignmentRequiresCanonicalConfig(t *testing.T) {
	manager := NewManager(true, Ultra)
	before, err := manager.TurnForController("session", "ws", "/ponytail lite", "turn")
	if err != nil || before.Mode != Lite {
		t.Fatalf("initial mode=%#v err=%v", before, err)
	}
	for _, command := range []string{"/ponytail default full", "$ponytail:ponytail default off"} {
		result, err := manager.TurnForController("session", "ws", command, "turn")
		if err != nil || result.Mode != Lite || !strings.Contains(result.Notice, "config settings") {
			t.Fatalf("assignment %q unexpectedly changed session: %#v %v", command, result, err)
		}
		if mode, ok := RequestedMode(command); ok {
			t.Fatalf("assignment %q was parsed as transient mode %q", command, mode)
		}
	}
}

func TestManagerBoundsControllerWorkspaceState(t *testing.T) {
	manager := NewManager(true, Full)
	for i := 0; i < maxStates+3; i++ {
		workspaceID := "ws-" + strconv.Itoa(i)
		if _, err := manager.TurnForController("controller", workspaceID, "continue", "turn"); err != nil {
			t.Fatal(err)
		}
	}
	if len(manager.states) != maxStates || len(manager.stateOrder) != maxStates {
		t.Fatalf("unbounded states=%d order=%d", len(manager.states), len(manager.stateOrder))
	}
}

func TestManagerUsesConfiguredDefaultsAndResetsWorkspaceState(t *testing.T) {
	manager := NewManager(false, Ultra)
	inactive, err := manager.Turn("ws", "continue", "turn")
	if err != nil || inactive.Active || inactive.Mode != Off {
		t.Fatalf("inactive=%#v err=%v", inactive, err)
	}
	manager.SetDefaults(true, Lite)
	active, err := manager.Turn("ws", "continue", "turn")
	if err != nil || !active.Active || active.Mode != Lite || !strings.Contains(active.ActiveInstructions, "level: lite") {
		t.Fatalf("active=%#v err=%v", active, err)
	}
}

func TestManagerValidation(t *testing.T) {
	manager := NewManager(true, Full)
	if _, err := manager.Turn("", "x", "turn"); err == nil {
		t.Fatal("empty workspace accepted")
	}
	if _, err := manager.Turn("ws", "", "turn"); err == nil {
		t.Fatal("empty prompt accepted")
	}
	if _, err := manager.Turn("ws", "x", "bad"); err == nil {
		t.Fatal("invalid action accepted")
	}
}
