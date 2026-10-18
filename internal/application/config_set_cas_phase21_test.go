package application

import (
	"sync"
	"testing"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/configformat"
)

func TestDesktopCodeGraphConfigSetAtomicConcurrentGoWriters(t *testing.T) {
	root := t.TempDir()
	t.Setenv("CM_CONFIG_DIR", root)
	if err := configformat.SetRootPath(root); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = configformat.SetRootPath("") })
	if _, err := Initialize(InitOptions{}); err != nil {
		t.Fatal(err)
	}
	dispatcher := NewDispatcher()
	service := NewSettingService()
	if err := BindSettingOperations(dispatcher, service); err != nil {
		t.Fatal(err)
	}
	const participants = 8
	begin := make(chan struct{})
	results := make(chan error, participants)
	var wg sync.WaitGroup
	for i := 0; i < participants; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-begin
			_, err := dispatcher.Dispatch(WithOperationInterface(t.Context(), OperationInterfaceDesktop), DispatchRequest{
				Operation: capability.ConfigSet,
				Input: ConfigSetInput{
					Action: "set", Key: "integrations.codegraph.enabled",
					Value: "false", ExpectedValue: "true", CheckExpected: true,
				},
			})
			results <- err
		}()
	}
	close(begin)
	wg.Wait()
	close(results)
	succeeded, conflicts := 0, 0
	for err := range results {
		if err == nil {
			succeeded++
			continue
		}
		switch ErrorCodeOf(err) {
		case ErrorConflict:
			conflicts++
		default:
			t.Fatalf("unexpected Go config CAS failure: %v", err)
		}
	}
	if succeeded != 1 || conflicts != participants-1 {
		t.Fatalf("atomic CAS accepted conflicting Desktop writers: success=%d conflicts=%d", succeeded, conflicts)
	}
	status, err := service.Present(t.Context(), "integrations.codegraph.enabled")
	if err != nil || status.Value != "false" {
		t.Fatalf("Go owner did not persist winning CAS: %+v err=%v", status, err)
	}
	if _, err := service.SetWithOptions(t.Context(), "integrations.codegraph.enabled", "true", SettingSetOptions{}); err != nil {
		t.Fatalf("CLI-style Go config mutation failed after Desktop CAS: %v", err)
	}
	if _, err := dispatcher.Dispatch(WithOperationInterface(t.Context(), OperationInterfaceDesktop), DispatchRequest{
		Operation: capability.ConfigSet,
		Input:     ConfigSetInput{Action: "set", Key: "integrations.codegraph.enabled", Value: "false", ExpectedValue: "false", CheckExpected: true},
	}); ErrorCodeOf(err) != ErrorConflict {
		t.Fatalf("Go owner accepted stale Desktop snapshot after CLI writer: %v", err)
	}
}
