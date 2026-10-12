package browser

import (
	"context"
	"net"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"
)

// TestOwnedCDPTransportSmoke runs only against an explicitly launched,
// isolated Chrome instance. Normal Go tests never attach to an existing
// browser or use a person's ChatGPT profile.
//
// To opt in, a test harness must launch its own browser with a fresh
// --user-data-dir and supply its private browser websocket endpoint in
// CM_CODEMCP_OWNED_CDP_SMOKE_WS. No request to chatgpt.com is made here.
func TestOwnedCDPTransportSmoke(t *testing.T) {
	endpoint := strings.TrimSpace(os.Getenv("CM_CODEMCP_OWNED_CDP_SMOKE_WS"))
	if endpoint == "" {
		t.Skip("requires a separately owned, isolated CDP test browser")
	}
	parsed, err := url.Parse(endpoint)
	if err != nil || parsed.Scheme != "ws" ||
		!strings.HasPrefix(parsed.Path, "/devtools/browser/") ||
		parsed.RawQuery != "" || parsed.Fragment != "" {
		t.Fatal("owned test browser endpoint is not a CDP browser websocket")
	}
	host, _, err := net.SplitHostPort(parsed.Host)
	if err != nil || (host != "127.0.0.1" && host != "::1" && host != "localhost") {
		t.Fatal("owned test browser CDP endpoint must be private loopback")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
	defer cancel()
	client, err := newChromedpConnector().Connect(ctx, BrowserEndpoint{URL: endpoint})
	if err != nil {
		t.Fatalf("owned Chrome CDP connection failed: %v", err)
	}
	t.Cleanup(func() {
		closeCtx, closeCancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer closeCancel()
		_ = client.Close(closeCtx)
	})
	tab, err := client.NewTab(ctx, "about:blank")
	if err != nil {
		t.Fatalf("could not bind isolated browser tab: %v", err)
	}
	if tab.ID() == "" {
		t.Fatal("owned CDP tab lacks a target ID")
	}
	var result struct {
		Origin      string `json:"origin"`
		OwnedDOM    bool   `json:"owned_dom"`
		PromiseDone bool   `json:"promise_done"`
	}
	// Exercise exactly the Evaluate/AwaitPromise/JSON path used by the Go
	// managed ChatGPT driver. No user prompt is created or submitted.
	if err := tab.Evaluate(ctx, `(async()=>{
  if(location.href!=='about:blank')throw new Error('test CDP tab was not blank');
  const fixture=document.createElement('button');
  fixture.setAttribute('aria-pressed','false');
  fixture.textContent='Think';
  document.body.append(fixture);
  await new Promise(resolve=>setTimeout(resolve,20));
  return {origin:location.origin,owned_dom:document.querySelectorAll('button[aria-pressed]').length===1,
    promise_done:fixture.getAttribute('aria-pressed')==='false'};
})()`, &result); err != nil {
		t.Fatalf("CDP awaited DOM evaluation failed: %v", err)
	}
	if !result.OwnedDOM || !result.PromiseDone || result.Origin != "null" {
		t.Fatalf("CDP DOM result was not decoded or awaited: %+v", result)
	}
	if err := tab.Close(ctx); err != nil {
		t.Fatalf("owned CDP tab did not close: %v", err)
	}
	select {
	case <-tab.Done():
	case <-time.After(time.Second):
		t.Fatal("CDP owned target did not report closure")
	}
}
