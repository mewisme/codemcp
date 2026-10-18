package application

import (
	"context"
	"os"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/integrations/chatgptweb"
)

func TestChatGPTWebEffortInventoryAvailableAfterRuntimeRestart(t *testing.T) {
	root := t.TempDir()
	profile := applicationTestProfile(root)
	if err := os.MkdirAll(profile.LocalPath, 0700); err != nil {
		t.Fatal(err)
	}
	if err := chatgptweb.WriteAuthMarker(root, time.Now()); err != nil {
		t.Fatal(err)
	}
	newService := func() *ChatGPTWebService {
		return newApplicationChatGPTWebTestService(root, applicationChatGPTWebConfig(), profile)
	}
	first := newService()
	key, err := first.effortKey(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	levels := chatgptweb.EffortInventory{Mode: "slider", Levels: []int{2, 3, 4, 5}, CheckedAt: time.Now()}
	if err := first.effortStore.Save(key, levels); err != nil {
		t.Fatal(err)
	}
	second := newService()
	second.NewManager = nil
	got, err := second.EffortLevels(context.Background())
	if err != nil || !got.SameLevels(levels) {
		t.Fatalf("persistent effort inventory not usable without opening browser: got=%+v err=%v", got, err)
	}
}
