package application

import (
	"context"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/upstream"
)

func TestDesktopUpstreamCASRejectsStaleAcrossInterfaces(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager := upstream.NewManager(upstream.NewStore(filepath.Join(t.TempDir(), "servers.json")))
	if err := manager.Load(); err != nil {
		t.Fatal(err)
	}
	initial := upstream.Server{ID: "shared", Name: "before", Enabled: true, Transport: "stdio", Command: "node", Env: map[string]string{"API_TOKEN": "private"}}
	if err := manager.Add(initial); err != nil {
		t.Fatal(err)
	}
	var reconciles atomic.Int32
	service := NewUpstreamService(manager, func(context.Context) error { reconciles.Add(1); return nil })
	dispatcher := NewDispatcher()
	if err := BindUpstreamOperations(dispatcher, service); err != nil {
		t.Fatal(err)
	}
	desktop := WithOperationInterface(t.Context(), OperationInterfaceDesktop)
	original, _ := manager.Get("shared")
	token, err := desktopUpstreamFingerprint(original)
	if err != nil {
		t.Fatal(err)
	}
	cliChanged := original
	cliChanged.Name = "from-cli"
	if _, err := service.Update(t.Context(), "shared", cliChanged); err != nil {
		t.Fatal(err)
	}
	for _, operation := range []capability.ID{capability.UpstreamServerConfigure, capability.UpstreamServerEnable, capability.UpstreamServerDisable, capability.UpstreamServerRemove} {
		input := any(UpstreamIDInput{ID: "shared", ExpectedFingerprint: token})
		if operation == capability.UpstreamServerConfigure {
			input = UpstreamUpdateInput{ID: "shared", ExpectedFingerprint: token, Server: initial}
		}
		if _, err := dispatcher.Dispatch(desktop, DispatchRequest{Operation: operation, Input: input}); ErrorCodeOf(err) != ErrorConflict {
			t.Errorf("%s stale token error=%v", operation, err)
		}
	}
	current, ok := manager.Get("shared")
	if !ok || current.Name != "from-cli" || !current.Enabled || current.Env["API_TOKEN"] != "private" {
		t.Fatalf("stale mutation changed state: %#v, exists=%v", current, ok)
	}
	if reconciles.Load() != 1 {
		t.Fatalf("rejected writers reconciled runtime: %d", reconciles.Load())
	}
	fresh, err := desktopUpstreamFingerprint(current)
	if err != nil {
		t.Fatal(err)
	}
	input := current
	input.Name = "from-desktop"
	input.Env["API_TOKEN"] = "<redacted>"
	if _, err := dispatcher.Dispatch(desktop, DispatchRequest{
		Operation: capability.UpstreamServerConfigure,
		Input:     UpstreamUpdateInput{ID: "shared", ExpectedFingerprint: fresh, Server: input},
	}); err != nil {
		t.Fatal(err)
	}
	current, _ = manager.Get("shared")
	if current.Name != "from-desktop" || current.Env["API_TOKEN"] != "private" {
		t.Fatalf("Desktop secret-preserving mutation failed: %#v", current)
	}
}

func TestConcurrentDesktopUpstreamTokensAllowAtMostOneMutation(t *testing.T) {
	t.Setenv("CM_CONFIG_DIR", t.TempDir())
	manager := upstream.NewManager(upstream.NewStore(filepath.Join(t.TempDir(), "servers.json")))
	if err := manager.Load(); err != nil {
		t.Fatal(err)
	}
	initial := upstream.Server{ID: "parallel", Name: "before", Enabled: true, Transport: "stdio", Command: "node"}
	if err := manager.Add(initial); err != nil {
		t.Fatal(err)
	}
	service := NewUpstreamService(manager)
	dispatcher := NewDispatcher()
	if err := BindUpstreamOperations(dispatcher, service); err != nil {
		t.Fatal(err)
	}
	current, _ := manager.Get("parallel")
	token, err := desktopUpstreamFingerprint(current)
	if err != nil {
		t.Fatal(err)
	}
	var ready sync.WaitGroup
	ready.Add(2)
	start := make(chan struct{})
	codes := make(chan error, 2)
	for _, name := range []string{"first", "second"} {
		name := name
		go func() {
			request := current
			request.Name = name
			ready.Done()
			<-start
			_, err := dispatcher.Dispatch(WithOperationInterface(t.Context(), OperationInterfaceDesktop), DispatchRequest{
				Operation: capability.UpstreamServerConfigure,
				Input:     UpstreamUpdateInput{ID: "parallel", ExpectedFingerprint: token, Server: request},
			})
			codes <- err
		}()
	}
	ready.Wait()
	close(start)
	a, b := <-codes, <-codes
	if !((a == nil && ErrorCodeOf(b) == ErrorConflict) || (b == nil && ErrorCodeOf(a) == ErrorConflict)) {
		t.Fatalf("concurrent writers results: %v, %v", a, b)
	}
	value, _ := manager.Get("parallel")
	if value.Name != "first" && value.Name != "second" {
		t.Fatalf("unexpected state: %#v", value)
	}
}
