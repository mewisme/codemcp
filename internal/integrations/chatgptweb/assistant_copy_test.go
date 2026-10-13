package chatgptweb

import (
	"context"
	"errors"
	"os"
	"strings"
	"sync"
	"testing"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/integrations/browser"
)

type offlineCopyResult struct {
	Status string `json:"status"`
	Format string `json:"format"`
	Text   string `json:"text"`
}

// Only this test package can set Driver.fixtureCopy. Production creation
// leaves it nil, even when the host browser offers document-start CDP.
type offlineCopyFixture struct {
	mu           sync.Mutex
	content      string
	prepareError error
	captureError error
	afterCapture func()
	block        bool
	prepares     int
	captures     int
	turnKeys     []string
}

func (f *offlineCopyFixture) Prepare(ctx context.Context, tab browser.BrowserTab) error {
	f.mu.Lock()
	f.prepares++
	err := f.prepareError
	f.mu.Unlock()
	if err != nil {
		return err
	}
	scriptTab, ok := tab.(browser.DocumentScriptTab)
	if !ok {
		return errors.New("offline target lacks document-start script")
	}
	return scriptTab.InstallDocumentScript(ctx, "/*offline-fixture-only*/(()=>{})()")
}

func (f *offlineCopyFixture) Capture(ctx context.Context, tab browser.BrowserTab, turnKey string) (string, error) {
	f.mu.Lock()
	f.captures++
	f.turnKeys = append(f.turnKeys, turnKey)
	content, err, change, block := f.content, f.captureError, f.afterCapture, f.block
	f.mu.Unlock()
	if block {
		<-ctx.Done()
		return "", ctx.Err()
	}
	if err != nil {
		return "", err
	}
	// The same expression is exercised in real offline Chromium/CDP tests.
	// It is never compiled into or invoked by production Copy handling.
	script, err := os.ReadFile("testdata/assistant-turn-capture-or-fallback.js")
	if err != nil {
		return "", err
	}
	fake, ok := tab.(*driverFakeTab)
	if !ok {
		return "", errors.New("offline Go test expected a synthetic tab")
	}
	fake.mu.Lock()
	fake.offlineCopyText = content
	fake.mu.Unlock()
	var output offlineCopyResult
	if err := tab.Evaluate(ctx, "/*codemcp:assistant-copy-fixture*/"+string(script), &output); err != nil {
		return "", err
	}
	if change != nil {
		change()
	}
	if output.Status != "captured_fixture_only" || output.Format != "markdown" {
		return "", errors.New("fixture did not prove an intercepted Markdown Copy")
	}
	return output.Text, nil
}

func readyFinalCopySurface(key, text string, assistants int) domSnapshot {
	snapshot := readySurface()
	snapshot.UserTurns = assistants
	snapshot.AssistantTurns = assistants
	snapshot.LatestAssistantText = text
	snapshot.LatestAssistantTurnKey = key
	snapshot.LatestCopyCount = 1
	snapshot.LatestCopyReady = true
	snapshot.CompletionActionVisible = true
	return snapshot
}

func TestCaptureFixtureFinalRejectsUnsafeOrChangedTurn(t *testing.T) {
	const originalMarkdown = "# Original\n\n**bold**\n\n| Key | Value |\n| --- | --- |\n| safe | yes |"
	cases := []struct {
		name      string
		mutate    func(*domSnapshot)
		captured  string
		err       error
		block     bool
		changeDOM bool
		wantCopy  bool
	}{
		{name: "valid", captured: originalMarkdown, wantCopy: true},
		{name: "not_chatgpt_origin", mutate: func(s *domSnapshot) { s.Origin = "https://other.example" }, captured: originalMarkdown},
		{name: "not_temporary", mutate: func(s *domSnapshot) { s.TemporaryChat = false }, captured: originalMarkdown},
		{name: "wrong_turn", mutate: func(s *domSnapshot) { s.LatestAssistantTurnKey = "prior" }, captured: originalMarkdown},
		{name: "duplicate_action", mutate: func(s *domSnapshot) { s.LatestCopyCount = 2 }, captured: originalMarkdown},
		{name: "missing_action", mutate: func(s *domSnapshot) { s.LatestCopyCount = 0 }, captured: originalMarkdown},
		{name: "disabled", mutate: func(s *domSnapshot) { s.LatestCopyReady = false }, captured: originalMarkdown},
		{name: "generating", mutate: func(s *domSnapshot) { s.Generating = true }, captured: originalMarkdown},
		{name: "active_tool", mutate: func(s *domSnapshot) { s.ToolActive = true }, captured: originalMarkdown},
		{name: "wrong_text", mutate: func(s *domSnapshot) { s.LatestAssistantText = "other" }, captured: originalMarkdown},
		{name: "failed_interceptor", captured: originalMarkdown, err: errors.New("interceptor not verified")},
		{name: "empty", captured: " \n"},
		{name: "invalid_utf8", captured: "\xffbad"},
		{name: "oversized", captured: strings.Repeat("x", managedagent.MaxResultBytes+1)},
		{name: "rerender_after_capture", captured: originalMarkdown, changeDOM: true},
		{name: "timeout", captured: originalMarkdown, block: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			tab := newDriverFakeTab()
			driver := testDriver(t, tab)
			driver.setState(TurnFinal)
			result := TurnResult{State: TurnFinal, Text: "visible answer", finalTurnKey: "final-key", finalTurnCount: 1}
			first := readyFinalCopySurface("final-key", result.Text, 1)
			if tc.mutate != nil {
				tc.mutate(&first)
			}
			tab.setSurfaces(first, first)
			fixture := &offlineCopyFixture{content: tc.captured, captureError: tc.err, block: tc.block}
			if tc.changeDOM {
				fixture.afterCapture = func() {
					tab.setSurfaces(readyFinalCopySurface("other-key", "new response", 2))
				}
			}
			driver.fixtureCopy = fixture
			if err := fixture.Prepare(t.Context(), tab); err != nil {
				t.Fatal(err)
			}
			out := driver.captureFixtureFinal(t.Context(), result)
			want := result.Text
			wantFormat := managedagent.ResultFormatPlaintext
			if tc.wantCopy {
				want, wantFormat = originalMarkdown, managedagent.ResultFormatMarkdown
			}
			if out.Text != want || out.ResultFormat != wantFormat {
				t.Fatalf("result=%#v, expected text=%q format=%s", out, want, wantFormat)
			}
			if tc.mutate != nil && fixture.captures != 0 {
				t.Fatal("unsafe DOM caused Copy invocation")
			}
			if tc.changeDOM && out.ResultFormat == managedagent.ResultFormatMarkdown {
				t.Fatal("stale post-capture DOM accepted")
			}
		})
	}
}

func TestDriverCaptureFixtureInitialAndFollowUpWithinSameTab(t *testing.T) {
	tab := newDriverFakeTab()
	driver := testDriver(t, tab)
	firstCapture := &offlineCopyFixture{content: "# Initial\n\n**bold**"}
	driver.fixtureCopy = firstCapture

	fresh := readySurface()
	submitted := fresh
	submitted.UserTurns, submitted.AssistantTurns, submitted.Generating = 1, 1, true
	final := readyFinalCopySurface("first-key", "first answer", 1)
	tab.setSurfaces(fresh, fresh, submitted, final)
	tab.attachText = "first question"

	one, err := driver.Start(t.Context(), TurnRequest{Prompt: "first question", WorkspaceID: "ws_test"})
	if err != nil {
		t.Fatal(err)
	}
	if one.ResultFormat != managedagent.ResultFormatMarkdown || one.Text != firstCapture.content ||
		one.finalTurnKey != "first-key" || !tab.scriptBeforeNavigation ||
		tab.documentScripts != 1 || len(tab.navigations) != 1 ||
		firstCapture.prepares != 1 || firstCapture.captures != 1 || firstCapture.turnKeys[0] != "first-key" {
		t.Fatalf("initial capture=%#v scripts=%d navigations=%v fixture=%#v", one, tab.documentScripts, tab.navigations, firstCapture)
	}

	firstCapture.mu.Lock()
	firstCapture.content = "## Follow-up\n\n- [x] task"
	firstCapture.mu.Unlock()
	submittedNext := final
	submittedNext.UserTurns, submittedNext.AssistantTurns, submittedNext.Generating = 2, 2, true
	finalNext := readyFinalCopySurface("second-key", "second answer", 2)
	tab.setSurfaces(final, final, submittedNext, finalNext)
	tab.attachText = "second question"

	two, err := driver.FollowUp(t.Context(), "second question")
	if err != nil {
		t.Fatal(err)
	}
	if two.ResultFormat != managedagent.ResultFormatMarkdown || two.Text != "## Follow-up\n\n- [x] task" ||
		two.finalTurnKey != "second-key" || len(tab.navigations) != 1 ||
		tab.documentScripts != 1 || firstCapture.captures != 2 ||
		firstCapture.turnKeys[1] != "second-key" {
		t.Fatalf("follow-up capture=%#v tab=%#v fixture=%#v", two, tab, firstCapture)
	}
}

func TestDriverMissingFixtureGuardNeverClicksAndFallsBack(t *testing.T) {
	tab := newDriverFakeTab()
	tab.documentScriptErr = errors.New("document start unavailable")
	fixture := &offlineCopyFixture{content: "# Should never be captured"}
	driver := testDriver(t, tab)
	driver.fixtureCopy = fixture
	fresh := readySurface()
	submitted := fresh
	submitted.UserTurns, submitted.AssistantTurns, submitted.Generating = 1, 1, true
	final := readyFinalCopySurface("final-key", "plaintext answer", 1)
	tab.setSurfaces(fresh, fresh, submitted, final)
	tab.attachText = "question"
	got, err := driver.Start(t.Context(), TurnRequest{Prompt: "question"})
	if err != nil || got.Text != "plaintext answer" ||
		got.ResultFormat != managedagent.ResultFormatPlaintext ||
		fixture.captures != 0 || driver.fixtureCopy != nil {
		t.Fatalf("unverified guard activated capture: result=%#v err=%v", got, err)
	}
}

func TestProductionDriverNeverInstallsGuardOrClicksEvenWhenCopyIsReady(t *testing.T) {
	tab := newDriverFakeTab()
	driver := testDriver(t, tab)
	fresh := readySurface()
	submitted := fresh
	submitted.UserTurns, submitted.AssistantTurns, submitted.Generating = 1, 1, true
	final := readyFinalCopySurface("final-key", "visible plaintext", 1)
	tab.setSurfaces(fresh, fresh, submitted, final)
	tab.attachText = "question"
	result, err := driver.Start(t.Context(), TurnRequest{Prompt: "question"})
	if err != nil {
		t.Fatal(err)
	}
	if result.Text != "visible plaintext" || result.ResultFormat != managedagent.ResultFormatPlaintext ||
		tab.documentScripts != 0 || tab.offlineCopyEvaluations != 0 {
		t.Fatalf("production attempted a Copy despite missing native Windows safety proof: result=%#v scripts=%d copies=%d",
			result, tab.documentScripts, tab.offlineCopyEvaluations)
	}
}

func TestCaptureFixtureRejectsCancelledContextAndParallelTabsStaySeparate(t *testing.T) {
	var wg sync.WaitGroup
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(index int) {
			defer wg.Done()
			tab := newDriverFakeTab()
			driver := testDriver(t, tab)
			driver.setState(TurnFinal)
			key := "turn-" + string(rune('a'+index))
			markdown := "# Agent " + key
			fixture := &offlineCopyFixture{content: markdown}
			driver.fixtureCopy = fixture
			if err := fixture.Prepare(context.Background(), tab); err != nil {
				t.Error(err)
				return
			}
			tab.setSurfaces(readyFinalCopySurface(key, "plaintext", 1))
			out := driver.captureFixtureFinal(context.Background(), TurnResult{
				State: TurnFinal, Text: "plaintext", finalTurnKey: key, finalTurnCount: 1,
			})
			if out.ResultFormat != managedagent.ResultFormatMarkdown || out.Text != markdown ||
				len(fixture.turnKeys) != 1 || fixture.turnKeys[0] != key {
				t.Errorf("parallel fixture=%#v, fixture=%#v", out, fixture)
			}
		}(i)
	}
	wg.Wait()

	tab := newDriverFakeTab()
	driver := testDriver(t, tab)
	driver.setState(TurnFinal)
	driver.fixtureCopy = &offlineCopyFixture{content: "# should not capture"}
	if err := driver.fixtureCopy.Prepare(context.Background(), tab); err != nil {
		t.Fatal(err)
	}
	tab.setSurfaces(readyFinalCopySurface("key", "text", 1))
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	got := driver.captureFixtureFinal(ctx, TurnResult{
		State: TurnFinal, Text: "text", finalTurnKey: "key", finalTurnCount: 1,
	})
	if got.ResultFormat != managedagent.ResultFormatPlaintext || got.Text != "text" {
		t.Fatalf("cancelled capture=%#v", got)
	}
}

func TestScopedAssistantCopyDOMReadOnlyExpression(t *testing.T) {
	expression := domSnapshotExpression()
	for _, required := range []string{
		"ownedBars", "turn-action-controls", "button[aria-label=\"Copy\"]",
		"latest_assistant_turn_key", "latest_copy_count", "latest_copy_ready",
		"el.closest('[data-turn-key],[data-testid^=\"conversation-turn-\"]')===latest",
	} {
		if !strings.Contains(expression, required) {
			t.Fatalf("DOM snapshot missing scoped assistant action proof %q", required)
		}
	}
	for _, forbidden := range []string{".click()", "clipboard.write", "execCommand", "navigator.clipboard"} {
		if strings.Contains(expression, forbidden) {
			t.Fatalf("read-only DOM snapshot includes side effect %q", forbidden)
		}
	}
}
