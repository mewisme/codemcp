package chatgptweb

import (
	"context"
	"math"
	"reflect"
	"strings"
	"testing"
)

func TestClassifyTaskEffort(t *testing.T) {
	cases := []struct {
		name string
		task string
		want EffortIntent
	}{
		{"short fact", "What is the capital of France?", EffortLow},
		{"arithmetic", "2 + 2 equals what?", EffortLow},
		{"simple Vietnamese", "Hôm nay là thứ mấy?", EffortLow},
		{"explain complex process", "How to migrate a distributed cluster?", EffortLow},
		{"explain implementation", "Giải thích cách implement kiến trúc đa module", EffortLow},
		{"quoted refactor", "What does 'refactor entire codebase' mean?", EffortLow},
		{"quoted code", "What is `migrate and refactor the system`?", EffortLow},
		{"quoted example", "Answer this: \"migrate the entire codebase\".", EffortLow},
		{"audit", "Audit the Desktop runtime session handling.", EffortMedium},
		{"audit Vietnamese", "Kiểm tra và phân tích lỗi runtime bị stuck", EffortMedium},
		{"audit mentions refactor plan", "Kiểm tra plan restructure có ảnh hưởng đến runtime không", EffortMedium},
		{"single fix", "Fix a broken submit button", EffortMedium},
		{"single implementation", "Implement a settings button", EffortMedium},
		{"single Vietnamese fix", "Sửa lỗi hiển thị titlebar", EffortMedium},
		{"analysis", "Investigate why the worker crashes", EffortMedium},
		{"test", "Write a regression test for the async handler", EffortMedium},
		{"complex refactor", "Refactor Desktop client across several modules", EffortHigh},
		{"migration", "Migrate the schema across distributed services", EffortHigh},
		{"multi-module", "Implement a cross-module recovery protocol", EffortHigh},
		{"architecture", "Redesign the application architecture", EffortHigh},
		{"whole-system Vietnamese", "Triển khai lại toàn bộ hệ thống với kiến trúc mới", EffortHigh},
		{"restructure Vietnamese", "Tái cấu trúc toàn bộ source desktop client", EffortHigh},
		{"multi-module Vietnamese", "Sửa lỗi nhiều module và triển khai kiểm thử", EffortHigh},
		{"neutral", "Thanks", EffortLow},
		{"empty", "", EffortLow},
		{"negated fix", "Do not fix this, just explain the term", EffortLow},
		{"negated Vietnamese", "Không cần sửa, chỉ giải thích lỗi", EffortLow},
		{"quoted code block", "Answer briefly.\n```text\nMigrate the entire monorepo and refactor the architecture\n```", EffortLow},
		{"blockquote instructions", "Give a quick answer.\n> Refactor the entire system\n> Implement a distributed migration", EffortLow},
		{"table quote", "Answer briefly.\n| migrate the whole architecture |", EffortLow},
		{"example quote", "Answer this briefly.\nExample: refactor the entire system", EffortLow},
		{"example high but real audit", "Audit the issue.\n```\nImplement migration of entire architecture\n```", EffortMedium},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := classifyTaskEffort(tc.task); got != tc.want {
				t.Fatalf("classifyTaskEffort(%q)=%q, want %q; filtered=%q", tc.task, got, tc.want, classificationText(tc.task))
			}
		})
	}
}

func TestEffortClassificationBoundedTaskAndQuoteIsolation(t *testing.T) {
	veryLarge := "What is Go?\n" + strings.Repeat("do not implement a distributed architecture migration\n", 10_000)
	if got := classifyTaskEffort(veryLarge); got != EffortLow {
		t.Fatalf("oversized example changed classification to %q", got)
	}
	if len(classificationText(veryLarge)) > maxEffortClassificationBytes {
		t.Fatal("classification exceeded bounded input")
	}
	if got := classifyTaskEffort("Audit the test.\n" + strings.Repeat("a", maxEffortClassificationBytes-15) + "🚀"); got != EffortMedium {
		t.Fatalf("UTF-8 boundary classification failed: %q", got)
	}
	if got := classificationText("Say hello.\n```\nMigrate the entire system.\n"); strings.Contains(got, "migrate") {
		t.Fatalf("unclosed code fence leaked into task intent: %q", got)
	}
}

func TestEffortResolutionPrecedenceAndInvalidOverrides(t *testing.T) {
	for _, tc := range []struct {
		task     string
		override EffortIntent
		want     EffortIntent
	}{
		{"migrate the whole architecture", "", EffortHigh},
		{"migrate the whole architecture", EffortAuto, EffortHigh},
		{"migrate the whole architecture", EffortLow, EffortLow},
		{"What is 2+2?", EffortMedium, EffortMedium},
		{"What is 2+2?", EffortHigh, EffortHigh},
		{"Audit the runtime", EffortLow, EffortLow},
	} {
		got, err := resolveEffortIntent(tc.task, tc.override)
		if err != nil || got != tc.want {
			t.Errorf("resolve(%q,%q) = %q, %v; want %q", tc.task, tc.override, got, err, tc.want)
		}
	}
	for _, invalid := range []EffortIntent{"invalid", "thinking", "HIGH", "minimal", "maximum"} {
		if _, err := resolveEffortIntent("task", invalid); err == nil {
			t.Errorf("invalid effort %q was accepted", invalid)
		}
	}
}

func TestEffortThinkAndSliderMappings(t *testing.T) {
	for _, tc := range []struct {
		effort  EffortIntent
		pressed bool
		ok      bool
	}{
		{EffortLow, true, true},
		{EffortMedium, true, true},
		{EffortHigh, true, true},
		{EffortAuto, false, false},
		{"invalid", false, false},
	} {
		pressed, ok := effortThinkState(tc.effort)
		if pressed != tc.pressed || ok != tc.ok {
			t.Fatalf("Think(%s): pressed=%t ok=%t", tc.effort, pressed, ok)
		}
	}
	for _, tc := range []struct {
		name           string
		min, max, step string
		wantTicks      []float64
		wantValues     [3]float64
	}{
		{"paid two ticks", "0", "1", "", []float64{0, 1}, [3]float64{1, 1, 1}},
		{"paid three ticks", "0", "2", "", []float64{0, 1, 2}, [3]float64{1, 1, 2}},
		{"paid six ticks", "0", "5", "1", []float64{0, 1, 2, 3, 4, 5}, [3]float64{1, 3, 5}},
		{"seven ticks offset", "-3", "3", "1", []float64{-3, -2, -1, 0, 1, 2, 3}, [3]float64{-2, 0, 3}},
		{"fractional five ticks", "0", "1", "0.25", []float64{0, .25, .5, .75, 1}, [3]float64{.25, .5, 1}},
		{"eight ticks", "10", "24", "2", []float64{10, 12, 14, 16, 18, 20, 22, 24}, [3]float64{12, 18, 24}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ticks, ok := sliderTicks(tc.min, tc.max, tc.step)
			if !ok || !reflect.DeepEqual(ticks, tc.wantTicks) {
				t.Fatalf("sliderTicks(%s,%s,%s)=%v, %v; want %v", tc.min, tc.max, tc.step, ticks, ok, tc.wantTicks)
			}
			for i, effort := range []EffortIntent{EffortLow, EffortMedium, EffortHigh} {
				got, ok := effortSliderTarget(effort, ticks)
				if !ok || got != tc.wantValues[i] {
					t.Fatalf("%s slider target=%v, %t; want=%v", effort, got, ok, tc.wantValues[i])
				}
			}
			available, ok := selectableEffortTicks(ticks)
			if !ok || !reflect.DeepEqual(available, ticks[1:]) {
				t.Fatalf("selectable effort levels=%v, %t; want=%v", available, ok, ticks[1:])
			}
			for level := 2; level <= len(ticks); level++ {
				got, ok := effortSliderTargetAtLevel(EffortLow, level, ticks)
				if !ok || got != ticks[level-1] {
					t.Fatalf("level %d target=%v valid=%t want=%v", level, got, ok, ticks[level-1])
				}
			}
			for _, level := range []int{-1, 1, len(ticks) + 1} {
				if _, ok := effortSliderTargetAtLevel(EffortHigh, level, ticks); ok {
					t.Fatalf("accepted unavailable level %d for %v", level, ticks)
				}
			}
		})
	}
	for _, invalid := range []struct{ min, max, step string }{
		{"", "2", "1"}, {"0", "0", "1"}, {"2", "1", "1"},
		{"NaN", "2", "1"}, {"0", "Inf", "1"}, {"0", "2", "0"},
		{"0", "5", "-1"}, {"0", "5", "banana"}, {"0", "5", "2"},
		{"0", "99", "1"}, {"0", "1", "0.001"},
	} {
		if _, ok := sliderTicks(invalid.min, invalid.max, invalid.step); ok {
			t.Errorf("invalid ARIA slider bounds accepted: %+v", invalid)
		}
	}
	for _, invalid := range [][]float64{nil, {0}, {2, 1}, {0, 0}, {0, math.NaN()}, {0, math.Inf(1)}, make([]float64, 65)} {
		if _, ok := effortSliderTarget(EffortHigh, invalid); ok {
			t.Errorf("invalid slider tick sequence accepted: %v", invalid)
		}
	}
	if _, ok := effortSliderTarget(EffortAuto, []float64{0, 1, 2}); ok {
		t.Fatal("auto must be resolved before mapping to a slider")
	}
}

func TestDriverClassifiesOriginalTaskBeforeBootstrapAndPreservesFollowup(t *testing.T) {
	tab := readyComposerTurnTab()
	bootstrap := "REFACTOR ALL MODULES; implement a distributed architecture migration"
	task := "What is 2 + 2?"
	tab.attachText = bootstrap + "\n\n" + task
	driver := testDriver(t, tab)
	result, err := driver.Start(context.Background(), TurnRequest{Bootstrap: bootstrap, Prompt: task, Model: "GPT-6"})
	if err != nil || result.State != TurnFinal {
		t.Fatalf("start failed: %+v %v", result, err)
	}
	driver.mu.Lock()
	intent, retained := driver.effortIntent, driver.request
	driver.mu.Unlock()
	if intent != EffortLow || retained.Prompt != "" || retained.Bootstrap != "" || retained.Model != "GPT-6" {
		t.Fatalf("bootstrap contaminated task classifier or changed explicit model: intent=%s retained=%+v", intent, retained)
	}
	if tab.probeCalls != 1 || tab.sendCalls != 1 {
		t.Fatal("effort classification unexpectedly bypassed normal preparation")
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
	tab.attachText = "Migrate the entire codebase architecture"
	if _, err := driver.FollowUp(context.Background(), tab.attachText); err != nil {
		t.Fatal(err)
	}
	driver.mu.Lock()
	gotIntent := driver.effortIntent
	driver.mu.Unlock()
	if gotIntent != EffortLow || tab.probeCalls != 1 || tab.attachCalls != 2 || tab.sendCalls != 2 {
		t.Fatalf("follow-up modified retained effort or submission: effort=%s probe=%d attach=%d send=%d", gotIntent, tab.probeCalls, tab.attachCalls, tab.sendCalls)
	}
}

func TestDriverTypedEffortOverrideAndValidationBeforeNavigation(t *testing.T) {
	tab := readyComposerTurnTab()
	tab.attachText = "What is Go?"
	driver := testDriver(t, tab)
	if _, err := driver.Start(context.Background(), TurnRequest{Prompt: tab.attachText, Effort: EffortHigh}); err != nil {
		t.Fatal(err)
	}
	driver.mu.Lock()
	got := driver.effortIntent
	driver.mu.Unlock()
	if got != EffortHigh {
		t.Fatalf("typed override lost: %s", got)
	}
	bad := newDriverFakeTab()
	driver = testDriver(t, bad)
	if _, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", Effort: "extreme"}); err == nil {
		t.Fatal("invalid typed effort override was accepted")
	}
	if len(bad.navigations) != 0 {
		t.Fatal("invalid effort navigated a managed browser")
	}
	for _, level := range []int{1, -1, 65} {
		bad = newDriverFakeTab()
		driver = testDriver(t, bad)
		if _, err := driver.Start(context.Background(), TurnRequest{Prompt: "task", EffortLevel: level}); err == nil || len(bad.navigations) != 0 {
			t.Fatalf("invalid level %d navigated managed browser: err=%v navigations=%d", level, err, len(bad.navigations))
		}
	}
}
