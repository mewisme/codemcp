package caveman

import (
	"strconv"
	"strings"
	"sync"
	"testing"
)

func TestRequestedMode(t *testing.T) {
	cases := map[string]Mode{
		"/caveman":                          Full,
		"/caveman lite":                     Lite,
		"@caveman ultra":                    Ultra,
		"$caveman wenyan":                   WenyanFull,
		"/caveman wenyan-lite":              WenyanLite,
		"/caveman wenyan-full":              WenyanFull,
		"/caveman wenyan-ultra":             WenyanUltra,
		"/caveman \"ultra\"":                Ultra,
		"/caveman off":                      Off,
		"stop caveman":                      Off,
		"please switch back to normal mode": Off,
		"turn on caveman mode":              Full,
		"talk like caveman":                 Full,
		"be brief":                          Full,
		"/caveman default":                  Full,
		"/ultracave":                        Ultra,
		"/megacave":                         WenyanFull,
		"@ultracave":                        Ultra,
		"$megacave":                         WenyanFull,
	}
	for prompt, expected := range cases {
		value, ok := RequestedMode(prompt, Full)
		if !ok || value != expected {
			t.Fatalf("%q => %q %v, want %q", prompt, value, ok, expected)
		}
	}
	if value, ok := RequestedMode("/caveman", WenyanUltra); !ok || value != WenyanUltra {
		t.Fatalf("configured default => %q %v", value, ok)
	}
	if value, ok := RequestedMode("/caveman default", WenyanUltra); !ok || value != WenyanUltra {
		t.Fatalf("explicit configured default => %q %v", value, ok)
	}
}

func TestRequestedModeAvoidsFalseTriggers(t *testing.T) {
	for _, prompt := range []string{
		"normal user prompt",
		"how do I exit vim normal mode?",
		"what is caveman mode?",
		"does caveman lite drop articles?",
		"the docs say \"stop caveman\" to disable it",
		"be brief in the summary",
		"/other stop caveman",
		"/caveman review",
		"/caveman ?",
		"/caveman status",
		"/caveman default ultra",
		"/caveman default off",
		"how do I stop caveman?",
		"the user wants me to stop caveman after this message",
		"please explain how to turn on caveman mode",
		"what does 'stop caveman' do?",
		"'stop caveman'",
		"`stop caveman`",
		"```\nstop caveman\n```",
		"```text\n/caveman off\n```",
		"see this sample: `turn on caveman mode`",
		"the documentation mentions normal mode and caveman",
		"the brief should say be brief",
		"write a comment containing: stop caveman",
		"caveman mode is a style, not an activation",
		"please stop caveman from parsing this example?",
		"/other /caveman off",
	} {
		if value, ok := RequestedMode(prompt, Full); ok {
			t.Fatalf("%q unexpectedly requested %q", prompt, value)
		}
	}
}

func TestNormalizeModes(t *testing.T) {
	for _, mode := range []Mode{Lite, Full, Ultra, WenyanLite, WenyanFull, WenyanUltra} {
		if value, ok := NormalizeRuntimeMode(" " + strings.ToUpper(string(mode)) + " "); !ok || value != mode {
			t.Fatalf("runtime mode %q => %q %v", mode, value, ok)
		}
	}
	for _, mode := range []Mode{Off, Lite, Full, Ultra, WenyanLite, WenyanFull, WenyanUltra} {
		if value, ok := NormalizeMode(string(mode)); !ok || value != mode {
			t.Fatalf("mode %q => %q %v", mode, value, ok)
		}
	}
	if value, ok := NormalizeMode("wenyan"); !ok || value != WenyanFull {
		t.Fatalf("wenyan alias => %q %v", value, ok)
	}
	if _, ok := NormalizeRuntimeMode("wenyan"); ok {
		t.Fatal("wenyan alias must not be persisted as configured runtime mode")
	}
}

func TestInstructionsFilterIntensity(t *testing.T) {
	modes := []Mode{Lite, Full, Ultra, WenyanLite, WenyanFull, WenyanUltra}
	for _, mode := range modes {
		value := Instructions(mode)
		if !strings.HasPrefix(value, "CAVEMAN MODE ACTIVE — level: "+string(mode)) || !strings.Contains(value, "## Rules") || !strings.Contains(value, "## Auto-Clarity") {
			t.Fatalf("%s instructions missing header/common rules", mode)
		}
		for _, candidate := range modes {
			row := "| **" + string(candidate) + "** |"
			example := "- " + string(candidate) + ": \""
			if candidate == mode {
				if !strings.Contains(value, row) {
					t.Fatalf("%s instructions missing own intensity row", mode)
				}
			} else if strings.Contains(value, row) || strings.Contains(value, example) {
				t.Fatalf("%s instructions retained %s-specific content", mode, candidate)
			}
		}
	}
	if Instructions(Off) != "" {
		t.Fatal("off instructions must be empty")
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
	result, err = manager.Turn("ws", "/caveman wenyan-full", "turn")
	if err != nil || result.Mode != WenyanFull || !strings.Contains(result.ActiveInstructions, "level: wenyan-full") {
		t.Fatalf("wenyan result=%#v err=%v", result, err)
	}
	result, err = manager.Turn("ws", "stop caveman", "turn")
	if err != nil || result.Mode != Off || result.Active || result.ActiveInstructions != "" || !strings.Contains(result.Notice, "earlier Caveman instructions no longer apply") {
		t.Fatalf("off result=%#v err=%v", result, err)
	}
}

func TestManagerIsolatesControllerAndWorkspace(t *testing.T) {
	manager := NewManager(true, Full)
	first, err := manager.TurnForController("client-a", "ws-a", "/caveman wenyan-ultra", "turn")
	if err != nil || first.Mode != WenyanUltra || first.ActiveInstructions == "" {
		t.Fatalf("client a=%#v err=%v", first, err)
	}
	otherClient, err := manager.TurnForController("client-b", "ws-a", "continue", "turn")
	if err != nil || otherClient.Mode != Full || otherClient.ActiveInstructions == "" {
		t.Fatalf("client b shared state=%#v err=%v", otherClient, err)
	}
	otherWorkspace, err := manager.TurnForController("client-a", "ws-b", "continue", "turn")
	if err != nil || otherWorkspace.Mode != Full || otherWorkspace.ActiveInstructions == "" {
		t.Fatalf("workspace shared state=%#v err=%v", otherWorkspace, err)
	}
	again, err := manager.TurnForController("client-a", "ws-a", "continue", "turn")
	if err != nil || again.Mode != WenyanUltra || again.ActiveInstructions != "" || again.RefreshHint == "" {
		t.Fatalf("client a lost state=%#v err=%v", again, err)
	}
	off, err := manager.TurnForController("client-a", "ws-a", "/caveman off", "turn")
	if err != nil || off.Active || off.Mode != Off || off.ActiveInstructions != "" || off.Notice == "" {
		t.Fatalf("off=%#v err=%v", off, err)
	}
	stillActive, err := manager.TurnForController("client-b", "ws-a", "continue", "status")
	if err != nil || stillActive.Mode != Full || !stillActive.Active || stillActive.Notice != "" {
		t.Fatalf("off leaked to other client=%#v err=%v", stillActive, err)
	}
	legacy, err := manager.Turn("ws-a", "/caveman ultra", "turn")
	if err != nil || legacy.Mode != Ultra {
		t.Fatalf("legacy Turn=%#v err=%v", legacy, err)
	}
	fallback, err := manager.TurnForController("  ", "ws-a", "continue", "turn")
	if err != nil || fallback.Mode != Ultra || fallback.ActiveInstructions != "" {
		t.Fatalf("legacy fallback inconsistent=%#v err=%v", fallback, err)
	}
}

func TestManagerStatusIsReadOnly(t *testing.T) {
	manager := NewManager(true, WenyanLite)
	for _, prompt := range []string{"/caveman off", "/megacave", "/caveman status", "stop caveman"} {
		status, err := manager.TurnForController("a", "ws", prompt, "status")
		if err != nil || status.Mode != WenyanLite || status.ActiveInstructions != "" || status.RefreshHint != "" || status.Notice != "" {
			t.Fatalf("status(%q)=%#v err=%v", prompt, status, err)
		}
	}
	if len(manager.states) != 0 || len(manager.stateOrder) != 0 {
		t.Fatalf("status allocated state: %#v", manager.states)
	}
	shortcut, err := manager.TurnForController("a", "ws", "/caveman status", "turn")
	if err != nil || shortcut.Mode != WenyanLite || shortcut.ActiveInstructions != "" {
		t.Fatalf("status command=%#v err=%v", shortcut, err)
	}
	if len(manager.states) != 0 {
		t.Fatalf("status command allocated state: %#v", manager.states)
	}
	first, err := manager.TurnForController("a", "ws", "continue", "turn")
	if err != nil || first.Mode != WenyanLite || first.ActiveInstructions == "" {
		t.Fatalf("status consumed first delivery=%#v err=%v", first, err)
	}
	status, err := manager.TurnForController("a", "ws", "/caveman off", "status")
	if err != nil || status.Mode != WenyanLite || status.ActiveInstructions != "" || status.RefreshHint == "" {
		t.Fatalf("status mutated existing session=%#v err=%v", status, err)
	}
	if manager.states[stateKey{"a", "ws"}].Mode != WenyanLite {
		t.Fatal("status changed stored mode")
	}
	refreshed, err := manager.TurnForController("a", "ws", "continue", "refresh")
	if err != nil || refreshed.Mode != WenyanLite || refreshed.ActiveInstructions == "" {
		t.Fatalf("refresh did not redeliver=%#v err=%v", refreshed, err)
	}
}

func TestManagerDefaultsAliasesAndOffNotice(t *testing.T) {
	manager := NewManager(false, WenyanFull)
	off, err := manager.TurnForController("a", "ws", "continue", "status")
	if err != nil || off.Active || off.Mode != Off {
		t.Fatalf("disabled defaults=%#v err=%v", off, err)
	}
	for _, test := range []struct {
		prompt string
		mode   Mode
	}{
		{"/caveman wenyan-lite", WenyanLite},
		{"/caveman ultra", Ultra},
		{"/ultracave", Ultra},
		{"/megacave", WenyanFull},
		{"/caveman", WenyanFull},
		{"/caveman off", Off},
		{"/caveman default", WenyanFull},
		{"/caveman wenyan-ultra", WenyanUltra},
		{"normal mode", Off},
	} {
		value, callErr := manager.TurnForController("a", "ws", test.prompt, "turn")
		if callErr != nil || value.Mode != test.mode || value.Active != (test.mode != Off) {
			t.Fatalf("%q result=%#v err=%v", test.prompt, value, callErr)
		}
		if test.mode == Off {
			if value.ActiveInstructions != "" || !strings.Contains(value.Notice, "earlier Caveman instructions no longer apply") {
				t.Fatalf("off must supersede previous instructions=%#v", value)
			}
		} else if !strings.Contains(value.ActiveInstructions, "level: "+string(test.mode)) {
			t.Fatalf("mode did not deliver instructions=%#v", value)
		}
	}
	before, err := manager.TurnForController("a", "ws", "/caveman full", "turn")
	if err != nil || before.Mode != Full {
		t.Fatalf("before assignment=%#v err=%v", before, err)
	}
	assignment, err := manager.TurnForController("a", "ws", "/caveman default ultra", "turn")
	if err != nil || assignment.Mode != Full || assignment.ActiveInstructions != "" || !strings.Contains(assignment.Notice, "config settings") {
		t.Fatalf("invalid transient default assignment=%#v err=%v", assignment, err)
	}
	manager.SetDefaults(true, Lite)
	reset, err := manager.TurnForController("a", "ws", "continue", "turn")
	if err != nil || reset.Mode != Lite || reset.ActiveInstructions == "" {
		t.Fatalf("changed defaults not applied=%#v err=%v", reset, err)
	}
	manager.SetDefaults(true, Lite)
	again, err := manager.TurnForController("a", "ws", "continue", "turn")
	if err != nil || again.ActiveInstructions != "" || again.RefreshHint == "" {
		t.Fatalf("unchanged defaults erased state=%#v err=%v", again, err)
	}
}

func TestManagerBoundsStateAndStatusAvoidsEviction(t *testing.T) {
	manager := NewManager(true, Full)
	if _, err := manager.TurnForController("protected", "ws", "/caveman ultra", "turn"); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < maxStates-1; i++ {
		if _, err := manager.TurnForController("churn", "ws-"+strconv.Itoa(i), "continue", "turn"); err != nil {
			t.Fatal(err)
		}
	}
	for i := 0; i < 8; i++ {
		status, err := manager.TurnForController("never-allocated", "ws-"+strconv.Itoa(i), "/caveman ultra", "status")
		if err != nil || status.Mode != Full {
			t.Fatalf("read-only status=%#v err=%v", status, err)
		}
	}
	if len(manager.states) != maxStates {
		t.Fatalf("status caused eviction or allocation: %d", len(manager.states))
	}
	for i := maxStates - 1; i < maxStates+8; i++ {
		if _, err := manager.TurnForController("churn", "ws-"+strconv.Itoa(i), "continue", "turn"); err != nil {
			t.Fatal(err)
		}
	}
	if len(manager.states) != maxStates || len(manager.stateOrder) != maxStates {
		t.Fatalf("unbounded states=%d order=%d", len(manager.states), len(manager.stateOrder))
	}
	protected, err := manager.TurnForController("protected", "ws", "continue", "status")
	if err != nil || protected.Mode != Ultra {
		t.Fatalf("eviction targeted wrong controller=%#v err=%v", protected, err)
	}
}

func TestManagerConcurrentControllers(t *testing.T) {
	manager := NewManager(true, Full)
	var wg sync.WaitGroup
	for i := 0; i < 24; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			client := "client-" + strconv.Itoa(i)
			for j := 0; j < 40; j++ {
				prompt, action := "/caveman ultra", "turn"
				if j%3 == 1 {
					prompt, action = "/caveman off", "status"
				} else if j%3 == 2 {
					prompt, action = "continue", "refresh"
				}
				if result, err := manager.TurnForController(client, "shared", prompt, action); err != nil || result.Mode != Ultra {
					t.Errorf("client=%s iteration=%d result=%#v err=%v", client, j, result, err)
				}
			}
		}(i)
	}
	wg.Wait()
}

func TestOneShotCommandAliasesAndEmbeddedGuidance(t *testing.T) {
	for _, sample := range []struct {
		prompt  string
		command string
	}{
		{"/caveman-help", "help"},
		{"@caveman:review a diff", "review"},
		{"$caveman:caveman-commit staged changes", "commit"},
		{"caveman help", "help"},
		{"/CAVEMAN-REVIEW code", "review"},
	} {
		got, ok := OneShotCommand(sample.prompt)
		if !ok || got != sample.command {
			t.Fatalf("one-shot %q = %q %v", sample.prompt, got, ok)
		}
		if guidance := OneShotInstructions(sample.command); guidance == "" {
			t.Fatalf("one-shot %q lacks embedded guidance", sample.command)
		}
	}
	for _, prompt := range []string{"", "caveman-commit", "/caveman-compress x", "/caveman-reviewer", "please caveman help", "/other /caveman-review"} {
		if command, ok := OneShotCommand(prompt); ok {
			t.Fatalf("unsupported one-shot %q became %q", prompt, command)
		}
	}
	if OneShotInstructions("invalid") != "" {
		t.Fatal("unknown one-shot accepted")
	}
}

func TestManagerOneShotsDoNotChangeOrConsumeMode(t *testing.T) {
	manager := NewManager(true, Lite)
	for _, command := range []string{"review", "commit", "help"} {
		result, err := manager.TurnForController("client", "ws", "/caveman-"+command+" source", "turn")
		if err != nil || result.OneShot != command || result.Mode != Lite || !result.Active || !strings.Contains(result.ActiveInstructions, "CAVEMAN ONE-SHOT") {
			t.Fatalf("one-shot %q=%#v err=%v", command, result, err)
		}
	}
	if len(manager.states) != 0 || len(manager.stateOrder) != 0 {
		t.Fatalf("one-shots allocated states: %#v", manager.states)
	}
	first, err := manager.TurnForController("client", "ws", "continue", "turn")
	if err != nil || first.ActiveInstructions == "" || first.Mode != Lite {
		t.Fatalf("one-shots consumed initial instruction=%#v err=%v", first, err)
	}
	status, err := manager.TurnForController("client", "ws", "/caveman-commit", "status")
	if err != nil || status.OneShot != "" || status.ActiveInstructions != "" || status.Mode != Lite {
		t.Fatalf("status triggered one-shot=%#v err=%v", status, err)
	}
	if _, err := manager.TurnForController("client", "ws", "/caveman off", "turn"); err != nil {
		t.Fatal(err)
	}
	oneShotOff, err := manager.TurnForController("client", "ws", "/caveman-review", "turn")
	if err != nil || oneShotOff.Mode != Off || !oneShotOff.Active || oneShotOff.OneShot != "review" || oneShotOff.ActiveInstructions == "" {
		t.Fatalf("disabled one-shot=%#v err=%v", oneShotOff, err)
	}
	after, err := manager.TurnForController("client", "ws", "continue", "turn")
	if err != nil || after.Mode != Off || after.Active || after.ActiveInstructions != "" {
		t.Fatalf("one-shot latched disabled mode=%#v err=%v", after, err)
	}
}

func TestManagerUsesConfiguredDefaultsAndResetsWorkspaceState(t *testing.T) {
	manager := NewManager(false, Ultra)
	inactive, err := manager.Turn("ws", "continue", "turn")
	if err != nil || inactive.Active || inactive.Mode != Off {
		t.Fatalf("inactive=%#v err=%v", inactive, err)
	}
	activated, err := manager.Turn("ws", "/caveman", "turn")
	if err != nil || !activated.Active || activated.Mode != Ultra {
		t.Fatalf("explicit activate=%#v err=%v", activated, err)
	}
	manager.SetDefaults(true, WenyanLite)
	active, err := manager.Turn("ws", "continue", "turn")
	if err != nil || !active.Active || active.Mode != WenyanLite || !strings.Contains(active.ActiveInstructions, "level: wenyan-lite") {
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
