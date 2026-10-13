package browser

import (
	"context"
	"testing"
)

func TestDocumentStartScriptRejectsEmptyOrNilTargets(t *testing.T) {
	shared := newChromedpBrowserTab(context.Background(), "shared-target", true)
	if err := (*chromedpBrowserTab)(nil).InstallDocumentScript(context.Background(), "window.fixture=true"); err == nil {
		t.Fatal("nil CDP target accepted a document-start injection")
	}
	if err := shared.InstallDocumentScript(context.Background(), ""); err == nil {
		t.Fatal("CDP target accepted an empty interception script")
	}
}
