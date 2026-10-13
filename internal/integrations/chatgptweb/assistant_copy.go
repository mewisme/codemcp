package chatgptweb

import (
	"context"
	"strings"
	"time"
	"unicode/utf8"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/integrations/browser"
)

// finalCopyFixture abstracts the page-local Copy interceptor. Production uses
// the document-start guard; isolated tests replace it with a synthetic fixture.
// Its name is retained for compatibility with existing test seams.
type finalCopyFixture interface {
	Prepare(context.Context, browser.BrowserTab) error
	Capture(context.Context, browser.BrowserTab, string) (string, error)
}

const fixtureCopyTimeout = 1200 * time.Millisecond

// captureFixtureFinal accepts Markdown only from the latest proven assistant
// action under a previously installed document-start interception. A guard
// failure, stale response or invalid payload returns unchanged DOM plaintext.
// Browser-native clipboard neutrality has not been established on Windows.
func (driver *Driver) captureFixtureFinal(ctx context.Context, result TurnResult) TurnResult {
	result.ResultFormat = managedagent.ResultFormatPlaintext
	if driver == nil || driver.fixtureCopy == nil || result.State != TurnFinal ||
		result.finalTurnKey == "" || result.finalTurnCount < 1 || driver.State() != TurnFinal {
		return result
	}
	captureCtx, cancel := context.WithTimeout(ctx, fixtureCopyTimeout)
	defer cancel()
	before, err := inspectDOM(captureCtx, driver.tab)
	if err != nil || !validFinalCopyFixture(before, result) {
		return result
	}
	markdown, err := driver.fixtureCopy.Capture(captureCtx, driver.tab, result.finalTurnKey)
	if err != nil || captureCtx.Err() != nil || !utf8.ValidString(markdown) ||
		strings.TrimSpace(markdown) == "" || len(markdown) > managedagent.MaxResultBytes {
		return result
	}
	after, err := inspectDOM(captureCtx, driver.tab)
	if err != nil || !validFinalCopyFixture(after, result) || before.LatestAssistantText != after.LatestAssistantText {
		return result
	}
	// Preserve the original intercepted Copy payload: never reconstruct
	// from HTML or truncate into a falsely verified Markdown result.
	result.Text = markdown
	result.ResultFormat = managedagent.ResultFormatMarkdown
	return result
}

func validFinalCopyFixture(snapshot domSnapshot, result TurnResult) bool {
	return snapshot.Origin == "https://chatgpt.com" && snapshot.TemporaryChat &&
		!snapshot.Generating && !snapshot.ToolActive &&
		snapshot.CompletionActionVisible && snapshot.LatestCopyCount == 1 &&
		snapshot.LatestCopyReady && snapshot.LatestAssistantTurnKey == result.finalTurnKey &&
		snapshot.AssistantTurns == result.finalTurnCount &&
		normalizePrompt(snapshot.LatestAssistantText) == result.Text
}
