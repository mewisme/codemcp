package chatgptweb

import (
	"context"
	"strings"
	"time"
	"unicode/utf8"

	managedagent "go.mewis.me/codemcp/internal/agent"
	"go.mewis.me/codemcp/internal/integrations/browser"
)

// finalCopyFixture exists for isolated test injection only. Production never
// assigns Driver.fixtureCopy: original ChatGPT Copy is unsafe to click until
// native Windows clipboard invariance has been proven in an isolated guest.
// The fixture is responsible for document-start isolation and interception.
type finalCopyFixture interface {
	Prepare(context.Context, browser.BrowserTab) error
	Capture(context.Context, browser.BrowserTab, string) (string, error)
}

const fixtureCopyTimeout = 1200 * time.Millisecond

// captureFixtureFinal never probes or clicks Copy in a production driver.
// Offline CDP fixtures must independently prove that their document-start
// guard intercepted all browser clipboard paths before returning Markdown.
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
	// The complete original fixture payload is preserved, never rebuilt
	// from HTML or truncated to masquerade as a valid Markdown capture.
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
