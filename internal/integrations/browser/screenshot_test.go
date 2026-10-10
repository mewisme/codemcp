package browser

import (
	"context"
	"errors"
	"testing"
)

func TestCaptureScreenshotRejectsUntrustedTab(t *testing.T) {
	m := &Manager{leases: map[string]*leaseRecord{"owner": {snapshot: LeaseSnapshot{AgentID: "owner", TabID: "tab", State: LeaseActive}}}}
	for _, request := range []ScreenshotRequest{
		{AgentID: "other", TabID: "tab"},
		{AgentID: "owner", TabID: "other"},
	} {
		_, err := m.CaptureScreenshot(context.Background(), request)
		if !errors.Is(err, ErrLeaseNotFound) {
			t.Fatalf("request %+v: got %v", request, err)
		}
	}
}

func TestCaptureScreenshotValidatesOptions(t *testing.T) {
	m := &Manager{}
	for _, request := range []ScreenshotRequest{
		{}, {AgentID: "a", TabID: "b", FullPage: true, Selector: "div"},
		{AgentID: "a", TabID: "b", Selector: string(make([]byte, 4097))},
	} {
		if _, err := m.CaptureScreenshot(context.Background(), request); err == nil {
			t.Fatalf("accepted invalid request: %+v", request)
		}
	}
}
