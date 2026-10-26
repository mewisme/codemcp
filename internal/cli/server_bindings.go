package cli

import (
	"context"
	"errors"
	"net"
	"net/http"
	"slices"

	"go.mewis.me/codemcp/internal/app"
	"go.mewis.me/codemcp/internal/config"
)

type httpBindings struct {
	cfg          config.Config
	plan         listenerPlan
	mcpListeners []net.Listener
	servers      []*http.Server
}

func openHTTPBindings(cfg config.Config, plan listenerPlan) (*httpBindings, error) {
	return openHTTPBindingsContext(context.Background(), cfg, plan)
}

func openHTTPBindingsContext(ctx context.Context, cfg config.Config, plan listenerPlan) (*httpBindings, error) {
	return openHTTPBindingsModeContext(ctx, cfg, plan, false)
}

func openHTTPBindingsExactContext(ctx context.Context, cfg config.Config, plan listenerPlan) (*httpBindings, error) {
	return openHTTPBindingsModeContext(ctx, cfg, plan, true)
}

func openHTTPBindingsModeContext(ctx context.Context, cfg config.Config, plan listenerPlan, exact bool) (*httpBindings, error) {
	if err := config.ValidateCloudflare(cfg); err != nil {
		return nil, err
	}
	if ctx == nil {
		return nil, errors.New("HTTP listener operation context is unavailable")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	bindings := &httpBindings{cfg: cfg, plan: plan}
	listen := listenOnHostsWithFallbackContext
	if exact {
		listen = listenOnHostsExactContext
	}
	var err error
	if cfg.HTTP.MCP.Enabled {
		bindings.mcpListeners, bindings.cfg.HTTP.MCP.Port, err = listen(ctx, "mcp", plan.Hosts, cfg.HTTP.MCP.Port)
		if err != nil {
			return nil, err
		}
	}
	if err := ctx.Err(); err != nil {
		// A listener acquired at the cancellation edge belongs to this
		// candidate only. Release it without touching the previously running
		// listener or either Desktop native transport and browser owner.
		bindings.CloseUnstarted()
		return nil, err
	}
	return bindings, nil
}

func (b *httpBindings) Start(runtime *app.App, errCh chan<- error) {
	if b == nil {
		return
	}
	b.servers = make([]*http.Server, 0, len(b.mcpListeners))
	for _, listener := range b.mcpListeners {
		server := newHTTPServer(runtime.MCPHandler())
		b.servers = append(b.servers, server)
		go serveHTTP(server, listener, errCh)
	}
}

func (b *httpBindings) Shutdown() error {
	if b == nil {
		return nil
	}
	err := shutdownServers(b.servers)
	closeListeners(b.mcpListeners)
	b.servers = nil
	b.mcpListeners = nil
	return err
}

func (b *httpBindings) CloseUnstarted() {
	if b == nil {
		return
	}
	closeListeners(b.mcpListeners)
	b.mcpListeners = nil
}

func networkConfigEqual(left, right config.Config) bool {
	return left.HTTP.MCP.Enabled == right.HTTP.MCP.Enabled && left.HTTP.MCP.Port == right.HTTP.MCP.Port && config.ExposureEqual(left.HTTP.Exposure, right.HTTP.Exposure)
}

func listenerPlanEqual(left, right listenerPlan) bool { return slices.Equal(left.Hosts, right.Hosts) }

func listenerPortsDisjoint(left config.Config, right config.Config) bool {
	leftPorts := map[int]struct{}{}
	if left.HTTP.MCP.Enabled {
		leftPorts[left.HTTP.MCP.Port] = struct{}{}
	}
	if right.HTTP.MCP.Enabled {
		if _, exists := leftPorts[right.HTTP.MCP.Port]; exists {
			return false
		}
	}
	return true
}

func restoreHTTPBindingsContext(ctx context.Context, runtime *app.App, cfg config.Config, plan listenerPlan, errCh chan<- error) (*httpBindings, error) {
	bindings, err := openHTTPBindingsExactContext(ctx, cfg, plan)
	if err != nil {
		return nil, err
	}
	bindings.Start(runtime, errCh)
	return bindings, nil
}

func serveHTTP(server *http.Server, listener net.Listener, errCh chan<- error) {
	if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
		errCh <- err
	}
}
