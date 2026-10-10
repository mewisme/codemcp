package chatgptweb

import (
	"context"
	"testing"
	"time"
)

func TestDriverCapturesFinalTitleAfterFirstPromptSubmission(t *testing.T) {
	tab := newDriverFakeTab()
	fresh := readySurface()
	fresh.Title = "ChatGPT"
	accepted := fresh
	accepted.UserTurns = 1
	accepted.Generating = true
	draft := accepted
	draft.Title = "Draft conversation - ChatGPT"
	renamed := accepted
	renamed.Title = "Actual generated title - ChatGPT"
	final := renamed
	final.AssistantTurns = 1
	final.Generating = false
	final.LatestAssistantText = "Task complete"
	final.CompletionActionVisible = true
	tab.setSurfaces(fresh, fresh, accepted, draft, renamed, final)
	tab.attachText = "task"
	driver := testDriver(t, tab)
	driver.titleStableFor = 2 * time.Millisecond
	driver.stableFinalFor = 15 * time.Millisecond
	var titles []string
	driver.SetTitleObserver(func(title string) {
		titles = append(titles, title)
	})

	result, err := driver.Start(context.Background(), TurnRequest{Prompt: "task"})
	if err != nil {
		t.Fatal(err)
	}
	if result.Text != "Task complete" {
		t.Fatalf("unexpected result: %#v", result)
	}
	if len(titles) != 1 || titles[0] != "Actual generated title - ChatGPT" {
		t.Fatalf("recorded wrong generated conversation title: %q", titles)
	}
}
