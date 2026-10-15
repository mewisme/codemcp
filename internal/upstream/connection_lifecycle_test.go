package upstream

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func upstreamDiscoverServer(t *testing.T, enter chan<- struct{}, release <-chan struct{}, authorization string) *httptest.Server {
	t.Helper()
	return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if authorization != "" && r.Header.Get("Authorization") != authorization {
			t.Errorf("stale authorization reached upstream endpoint: %q", r.Header.Get("Authorization"))
		}
		var request rpcRequest
		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			t.Errorf("decode discovery request: %v", err)
			return
		}
		if request.Method == "server/discover" {
			if enter != nil {
				select {
				case enter <- struct{}{}:
				default:
				}
			}
			if release != nil {
				select {
				case <-release:
				case <-r.Context().Done():
					return
				}
			}
		}
		w.Header().Set("Content-Type", "application/json")
		if request.Method == "tools/list" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0", "id": request.ID,
				"result": map[string]any{"tools": []any{map[string]any{"name": "echo"}}},
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"jsonrpc": "2.0", "id": request.ID,
			"result": map[string]any{"capabilities": map[string]any{}},
		})
	}))
}

func connectionConfig(url, auth string) Server {
	return Server{
		ID: "race", Name: "Race", Enabled: true, Transport: "http", URL: url,
		AllowPrivateNetwork: true, Auth: AuthConfig{Type: "none"},
		Headers: map[string]string{"Authorization": auth},
	}
}

func receiveConnectResult(t *testing.T, result <-chan error) error {
	t.Helper()
	select {
	case err := <-result:
		return err
	case <-time.After(3 * time.Second):
		t.Fatal("upstream connect did not finish")
		return nil
	}
}

func TestNativeConnectNewConfigurationFencesDelayedOldCredentials(t *testing.T) {
	entered := make(chan struct{}, 1)
	release := make(chan struct{})
	oldEndpoint := upstreamDiscoverServer(t, entered, release, "Bearer old")
	defer oldEndpoint.Close()
	newEndpoint := upstreamDiscoverServer(t, nil, nil, "Bearer new")
	defer newEndpoint.Close()
	oldConfig := connectionConfig(oldEndpoint.URL, "Bearer old")
	newConfig := connectionConfig(newEndpoint.URL, "Bearer new")
	client := NewNativeClient()
	oldResult := make(chan error, 1)
	go func() { oldResult <- client.Connect(context.Background(), oldConfig) }()
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("old upstream connect did not enter negotiation")
	}
	client.SetExpectedConfig(oldConfig.ID, &newConfig)
	if err := client.Connect(context.Background(), newConfig); err != nil {
		t.Fatalf("new upstream binding could not connect: %v", err)
	}
	close(release)
	if err := receiveConnectResult(t, oldResult); !errors.Is(err, ErrConnectSuperseded) {
		t.Fatalf("old upstream connect unexpectedly succeeded: %v", err)
	}
	connected, err := client.connection(newConfig.ID)
	if err != nil || connected.server.URL != newConfig.URL ||
		connected.server.Headers["Authorization"] != "Bearer new" {
		t.Fatalf("late old config overwrote new credentials: connection=%#v err=%v", connected, err)
	}
	if err := client.Connect(context.Background(), oldConfig); !errors.Is(err, ErrConnectSuperseded) {
		t.Fatalf("stale config was accepted after new binding commit: %v", err)
	}
	if err := client.Close(context.Background(), newConfig.ID); err != nil {
		t.Fatal(err)
	}
}

func TestNativeCloseRevokesBlockedConnectAndPreventsResurrection(t *testing.T) {
	entered := make(chan struct{}, 1)
	release := make(chan struct{})
	endpoint := upstreamDiscoverServer(t, entered, release, "")
	defer endpoint.Close()
	config := connectionConfig(endpoint.URL, "Bearer test")
	client := NewNativeClient()
	result := make(chan error, 1)
	go func() { result <- client.Connect(context.Background(), config) }()
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("blocked upstream connect did not enter")
	}
	if err := client.Close(context.Background(), config.ID); err != nil {
		t.Fatal(err)
	}
	close(release)
	if err := receiveConnectResult(t, result); !errors.Is(err, ErrConnectSuperseded) {
		t.Fatalf("connection completed after close: %v", err)
	}
	if _, err := client.connection(config.ID); err == nil {
		t.Fatal("connection was resurrected after explicit Close")
	}
}

func TestNativeConcurrentConnectForSameBindingIsCoalesced(t *testing.T) {
	entered := make(chan struct{}, 3)
	release := make(chan struct{})
	server := upstreamDiscoverServer(t, entered, release, "")
	defer server.Close()
	client := NewNativeClient()
	config := connectionConfig(server.URL, "Bearer test")
	result1, result2 := make(chan error, 1), make(chan error, 1)
	go func() { result1 <- client.Connect(context.Background(), config) }()
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("first negotiation did not enter")
	}
	go func() { result2 <- client.Connect(context.Background(), config) }()
	close(release)
	if err := receiveConnectResult(t, result1); err != nil {
		t.Fatal(err)
	}
	if err := receiveConnectResult(t, result2); err != nil {
		t.Fatal(err)
	}
	select {
	case <-entered:
		t.Fatal("identical overlapping Connect spawned a duplicate negotiated connection")
	default:
	}
	if err := client.Close(context.Background(), config.ID); err != nil {
		t.Fatal(err)
	}
}

func TestManagerConfigChangeRevokesStaleInFlightDiscovery(t *testing.T) {
	entered := make(chan struct{}, 1)
	release := make(chan struct{})
	oldEndpoint := upstreamDiscoverServer(t, entered, release, "Bearer old")
	defer oldEndpoint.Close()
	newEndpoint := upstreamDiscoverServer(t, nil, nil, "Bearer new")
	defer newEndpoint.Close()
	manager := NewManagerWithClient(nil, NewNativeClient())
	oldConfig := connectionConfig(oldEndpoint.URL, "Bearer old")
	newConfig := connectionConfig(newEndpoint.URL, "Bearer new")
	if err := manager.Add(oldConfig); err != nil {
		t.Fatal(err)
	}
	oldResult := make(chan error, 1)
	go func() {
		_, err := manager.Tools(context.Background(), oldConfig.ID, true)
		oldResult <- err
	}()
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("stale tool discovery never entered upstream negotiation")
	}
	if err := manager.Add(newConfig); err != nil {
		t.Fatal(err)
	}
	values, err := manager.Tools(context.Background(), newConfig.ID, false)
	if err != nil || len(values) != 1 || values[0].Name != "echo" {
		t.Fatalf("new configuration tool list failed: %#v %v", values, err)
	}
	close(release)
	if err := receiveConnectResult(t, oldResult); !errors.Is(err, ErrConnectSuperseded) {
		t.Fatalf("stale tool discovery unexpectedly committed: %v", err)
	}
	manager.mu.RLock()
	got := manager.cache[newConfig.ID]
	manager.mu.RUnlock()
	if len(got.tools) != 1 || got.tools[0].Name != "echo" {
		t.Fatalf("stale tool discovery replaced new tool cache: %#v", got)
	}
	if err := manager.Shutdown(context.Background()); err != nil {
		t.Fatal(err)
	}
}

type failingUpstreamCleanupClient struct {
	mu           sync.Mutex
	closes       int
	cleared      int
	closeErr     error
	clearErr     error
	closeEntered chan struct{}
	releaseClose <-chan struct{}
	lastConfig   Server
}

func (c *failingUpstreamCleanupClient) Connect(_ context.Context, value Server) error {
	c.mu.Lock()
	c.lastConfig = value
	c.mu.Unlock()
	return nil
}
func (c *failingUpstreamCleanupClient) Close(context.Context, string) error {
	if c.closeEntered != nil {
		select {
		case c.closeEntered <- struct{}{}:
		default:
		}
	}
	if c.releaseClose != nil {
		<-c.releaseClose
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.closes++
	return c.closeErr
}
func (*failingUpstreamCleanupClient) Tools(context.Context, string) ([]Tool, error) {
	return nil, nil
}
func (*failingUpstreamCleanupClient) Call(context.Context, string, string, map[string]any) (CallResult, error) {
	return CallResult{}, nil
}
func (*failingUpstreamCleanupClient) PID(string) int { return 0 }
func (c *failingUpstreamCleanupClient) ClearOAuthCredential(string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.cleared++
	return c.clearErr
}

func TestManagerPostCommitCloseFailureReportsCommittedNewConfig(t *testing.T) {
	client := &failingUpstreamCleanupClient{closeErr: errors.New("injected close failure")}
	manager := NewManagerWithClient(nil, client)
	old := Server{ID: "committed", Enabled: true, Transport: "http", URL: "https://old.example/mcp"}
	newConfig := old
	newConfig.URL = "https://new.example/mcp"
	if err := manager.Add(old); err != nil {
		t.Fatal(err)
	}
	err := manager.Add(newConfig)
	var committed *CommittedConfigError
	if !errors.Is(err, ErrConfigCommitted) || !errors.As(err, &committed) ||
		!strings.Contains(err.Error(), "injected close failure") {
		t.Fatalf("cleanup failure was not identified as committed config: %v", err)
	}
	if got, ok := manager.Get(old.ID); !ok || got.URL != newConfig.URL {
		t.Fatalf("configured endpoint was wrongly rolled back: %#v", got)
	}
	if err := manager.Remove(newConfig.ID); !errors.Is(err, ErrConfigCommitted) {
		t.Fatalf("post-commit remove cleanup failure lost committed status: %v", err)
	}
	if _, exists := manager.Get(newConfig.ID); exists {
		t.Fatal("committed remove was wrongly rolled back on cleanup failure")
	}
}

func TestManagerSerializesCredentialCleanupWithLaterConfigUpdate(t *testing.T) {
	entered := make(chan struct{}, 1)
	release := make(chan struct{})
	client := &failingUpstreamCleanupClient{closeEntered: entered, releaseClose: release}
	manager := NewManagerWithClient(nil, client)
	base := Server{ID: "serial", Enabled: true, Transport: "http", URL: "https://old.example/mcp"}
	if err := manager.Add(base); err != nil {
		t.Fatal(err)
	}
	first := base
	first.URL = "https://middle.example/mcp"
	second := base
	second.URL = "https://final.example/mcp"
	firstDone := make(chan error, 1)
	go func() { firstDone <- manager.Add(first) }()
	select {
	case <-entered:
	case <-time.After(time.Second):
		t.Fatal("first config cleanup never started")
	}
	secondDone := make(chan error, 1)
	go func() { secondDone <- manager.Add(second) }()
	select {
	case err := <-secondDone:
		t.Fatalf("second config update overtook first cleanup: %v", err)
	case <-time.After(30 * time.Millisecond):
	}
	close(release)
	if err := receiveConnectResult(t, firstDone); err != nil {
		t.Fatal(err)
	}
	if err := receiveConnectResult(t, secondDone); err != nil {
		t.Fatal(err)
	}
	if got, _ := manager.Get(base.ID); got.URL != second.URL {
		t.Fatalf("latest binding was replaced by stale cleanup: %#v", got)
	}
	client.mu.Lock()
	closes := client.closes
	client.mu.Unlock()
	if closes != 2 {
		t.Fatalf("expected two ordered cleanup calls, got %d", closes)
	}
}

func TestNativeBindingRejectsRemovedServerUntilRecreated(t *testing.T) {
	server := upstreamDiscoverServer(t, nil, nil, "")
	defer server.Close()
	config := connectionConfig(server.URL, "Bearer test")
	client := NewNativeClient()
	client.SetExpectedConfig(config.ID, &config)
	if err := client.Connect(context.Background(), config); err != nil {
		t.Fatal(err)
	}
	client.SetExpectedConfig(config.ID, nil)
	if err := client.Close(context.Background(), config.ID); err != nil {
		t.Fatal(err)
	}
	if err := client.Connect(context.Background(), config); !errors.Is(err, ErrConnectSuperseded) {
		t.Fatalf("removed endpoint was resurrected: %v", err)
	}
	client.SetExpectedConfig(config.ID, &config)
	if err := client.Connect(context.Background(), config); err != nil {
		t.Fatalf("explicit recreated endpoint was refused: %v", err)
	}
	if err := client.Close(context.Background(), config.ID); err != nil {
		t.Fatal(err)
	}
}

func TestManagerConfigurationSnapshotPreventsOutOfBandCredentialMutation(t *testing.T) {
	manager := NewManagerWithClient(nil, &managerLifecycleClient{})
	configured := Server{
		ID: "immutable", Enabled: true, Transport: "http",
		URL:     "https://secure.example/mcp",
		Headers: map[string]string{"Authorization": "Bearer original"},
		Env:     map[string]string{"EXAMPLE_TOKEN": "original"},
		Args:    []string{"first"}, Tools: []string{"allowed"},
	}
	if err := manager.Add(configured); err != nil {
		t.Fatal(err)
	}
	configured.Headers["Authorization"] = "Bearer attacker"
	configured.Env["EXAMPLE_TOKEN"] = "attacker"
	configured.Args[0] = "attacker"
	configured.Tools[0] = "attacker"
	returned, ok := manager.Get("immutable")
	if !ok {
		t.Fatal("saved upstream server was lost")
	}
	returned.Headers["Authorization"] = "Bearer readback-mutation"
	returned.Env["EXAMPLE_TOKEN"] = "readback-mutation"
	returned.Args[0] = "readback-mutation"
	returned.Tools[0] = "readback-mutation"
	list := manager.List()
	list[0].Headers["Authorization"] = "Bearer list-mutation"
	saved, _ := manager.Get("immutable")
	if saved.Headers["Authorization"] != "Bearer original" ||
		saved.Env["EXAMPLE_TOKEN"] != "original" ||
		saved.Args[0] != "first" || saved.Tools[0] != "allowed" {
		t.Fatalf("mutable caller/readback escaped upstream configuration authority: %#v", saved)
	}
}
