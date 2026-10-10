package chatgptweb

import (
	"reflect"
	"testing"
	"time"
)

func TestTitleTrackerUsesLastStableGeneratedConversationTitle(t *testing.T) {
	var titles []string
	tracker := &titleTracker{
		initial:   "ChatGPT",
		stableFor: 1500 * time.Millisecond,
		emit:      func(title string) { titles = append(titles, title) },
	}
	now := time.Now()
	sample := func(title, origin string, offset time.Duration) {
		tracker.observe(domSnapshot{Title: title, Origin: origin}, now.Add(offset))
	}
	sample("Ignore this", "https://example.com", 0)
	sample("ChatGPT", "https://chatgpt.com", time.Millisecond)
	sample("New chat - ChatGPT", "https://chatgpt.com", 2*time.Millisecond)
	sample("Initial working title - ChatGPT", "https://chatgpt.com", 10*time.Millisecond)
	sample("Final generated title - ChatGPT", "https://chatgpt.com", 100*time.Millisecond)
	sample("Final generated title - ChatGPT", "https://chatgpt.com", time.Second)
	if len(titles) != 0 {
		t.Fatalf("published a transient title: %q", titles)
	}
	sample("Final generated title - ChatGPT", "https://chatgpt.com", 2*time.Second)
	sample("Final generated title - ChatGPT", "https://chatgpt.com", 3*time.Second)
	if !reflect.DeepEqual(titles, []string{"Final generated title - ChatGPT"}) {
		t.Fatalf("did not publish last stable title: %q", titles)
	}
	// The provider may rename the conversation again; metadata follows the
	// newest stable title rather than keeping a stale first observation.
	sample("Renamed conversation - ChatGPT", "https://chatgpt.com", 4*time.Second)
	sample("Renamed conversation - ChatGPT", "https://chatgpt.com", 6*time.Second)
	if !reflect.DeepEqual(titles, []string{
		"Final generated title - ChatGPT", "Renamed conversation - ChatGPT",
	}) {
		t.Fatalf("did not replace title when provider renamed it: %q", titles)
	}
}
