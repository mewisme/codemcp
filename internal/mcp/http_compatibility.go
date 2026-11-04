package mcp

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"

	"go.mewis.me/codemcp/internal/auth"
	"go.mewis.me/codemcp/internal/tools"
)

type sdkHTTPIngress struct {
	closed        atomic.Bool
	once          sync.Once
	closeOnce     sync.Once
	requestMu     sync.Mutex
	requests      sync.WaitGroup
	ctx           context.Context
	cancel        context.CancelFunc
	closedDone    chan struct{}
	server        *SDKServer
	handler       http.Handler
	modernServer  *SDKServer
	modernHandler http.Handler
	principalMu   sync.Mutex
	principals    map[string]*SDKServer
	err           error
}

func (i *sdkHTTPIngress) close() {
	i.requestMu.Lock()
	i.closed.Store(true)
	i.requestMu.Unlock()
	i.once.Do(func() { i.err = errors.New("HTTP MCP runtime has been closed") })
	i.closeOnce.Do(func() {
		i.closedDone = make(chan struct{})
		if i.cancel != nil {
			i.cancel()
		}
		// A tool may disable its own transport; drain after that tool can return.
		go func() {
			defer close(i.closedDone)
			if i.server != nil {
				i.server.Close()
			}
			if i.modernServer != nil {
				i.modernServer.Close()
			}
			i.principalMu.Lock()
			servers := i.principals
			i.principals = nil
			i.principalMu.Unlock()
			for _, server := range servers {
				server.Close()
			}
			i.requests.Wait()
			// An admitted initialization may have connected after the first snapshot.
			i.server.closeSessions()
			i.modernServer.closeSessions()
		}()
	})
}

func (i *sdkHTTPIngress) beginRequest() bool {
	i.requestMu.Lock()
	defer i.requestMu.Unlock()
	if i.closed.Load() {
		return false
	}
	i.requests.Add(1)
	return true
}

// CompatibleHandler serves the standard MCP Streamable HTTP protocol alongside
// CodeMCP's extended HTTP protocol. Extended requests explicitly identify
// themselves with the mirrored method/protocol headers. Standard MCP clients
// (including Codex) use initialize and must reach the SDK protocol handler.
func (h *HTTPRuntime) CompatibleHandler(cloudflare bool) (http.Handler, error) {
	if h == nil || h.Server == nil || h.Server.Tools == nil {
		return nil, errors.New("HTTP MCP runtime is unavailable")
	}
	ingress, source := &h.localSDK, "http"
	if cloudflare {
		ingress, source = &h.cloudflareSDK, "cloudflare"
	}
	if ingress.closed.Load() {
		return nil, errors.New("HTTP MCP runtime has been closed")
	}
	ingress.once.Do(func() {
		ingress.ctx, ingress.cancel = context.WithCancel(context.Background())
		profile := h.Server.Profile
		if cloudflare && (profile == nil || profile.ID() == BaseProfileID) {
			profile = OpenAIProfile()
		}
		ingress.server, ingress.err = NewSDKServerWithProfileAuth(h.Server.Tools, source, "", "", profile, h.Server.AuthRequirements...)
		if ingress.err != nil {
			return
		}
		// Only stateful, transport-validated sessions may own a controller.
		// Other SDK HTTP entry points retain their default stateless identity policy.
		ingress.server.TrustedHTTPSessions = true
		ingress.handler = sdkmcp.NewStreamableHTTPHandler(func(*http.Request) *sdkmcp.Server {
			return ingress.server.Server
		}, &sdkmcp.StreamableHTTPOptions{
			Stateless:                    false,
			SessionTimeout:               30 * time.Minute,
			PropagateRequestCancellation: true,
		})
		ingress.modernServer, ingress.err = NewSDKServerWithProfileAuth(h.Server.Tools, source, "", "", profile, h.Server.AuthRequirements...)
		if ingress.err != nil {
			return
		}
		ingress.modernHandler = sdkmcp.NewStreamableHTTPHandler(func(r *http.Request) *sdkmcp.Server {
			principal := auth.VerifiedTokenPrincipal(r.Context())
			if principal == "" {
				return ingress.modernServer.Server
			}
			ingress.principalMu.Lock()
			defer ingress.principalMu.Unlock()
			if ingress.closed.Load() {
				return nil
			}
			if server := ingress.principals[principal]; server != nil {
				return server.Server
			}
			server, err := NewSDKServerWithProfileAuth(h.Server.Tools, source, "", "", profile, h.Server.AuthRequirements...)
			if err != nil {
				return nil
			}
			server.authPrincipal = "authenticated:" + source + ":" + principal
			if ingress.principals == nil {
				ingress.principals = make(map[string]*SDKServer)
			}
			ingress.principals[principal] = server
			return server.Server
		}, &sdkmcp.StreamableHTTPOptions{Stateless: true, PropagateRequestCancellation: true})
	})
	if ingress.err != nil {
		return nil, ingress.err
	}
	if ingress.closed.Load() {
		return nil, errors.New("HTTP MCP runtime has been closed")
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !ingress.beginRequest() {
			http.Error(w, "MCP transport has been closed", http.StatusServiceUnavailable)
			return
		}
		defer ingress.requests.Done()
		ctx, cancel := context.WithCancel(r.Context())
		defer cancel()
		stop := context.AfterFunc(ingress.ctx, cancel)
		defer stop()
		r = r.WithContext(ctx)
		if hasCodeMCPExtendedHeaders(r.Header) {
			r = r.WithContext(tools.WithCallSource(r.Context(), source))
			if principal := auth.VerifiedTokenPrincipal(r.Context()); principal != "" {
				r = r.WithContext(tools.WithTrustedControllerID(r.Context(), "authenticated:"+source+":"+principal))
			}
			h.ServeHTTP(w, r)
			return
		}
		if modernStandardRequest(r) {
			ingress.modernHandler.ServeHTTP(w, r)
			return
		}
		ingress.handler.ServeHTTP(w, r)
	}), nil
}

func hasCodeMCPExtendedHeaders(headers http.Header) bool {
	for name := range headers {
		if strings.EqualFold(name, MethodHeader) || strings.EqualFold(name, NameHeader) || strings.HasPrefix(strings.ToLower(name), "mcp-param-") {
			return true
		}
	}
	return false
}

type replayMCPBody struct {
	io.Reader
	io.Closer
}

func modernStandardRequest(r *http.Request) bool {
	if strings.TrimSpace(r.Header.Get(ProtocolVersionHeader)) >= SupportedProtocolVersion {
		return true
	}
	if r.Method != http.MethodPost || r.Body == nil {
		return false
	}
	const maxProbeBytes = 1 << 20
	body := r.Body
	data, err := io.ReadAll(io.LimitReader(body, maxProbeBytes+1))
	r.Body = &replayMCPBody{Reader: io.MultiReader(bytes.NewReader(data), body), Closer: body}
	if err != nil || len(data) > maxProbeBytes {
		return false
	}
	var rpc struct {
		Params struct {
			ProtocolVersion string                     `json:"protocolVersion"`
			Meta            map[string]json.RawMessage `json:"_meta"`
		} `json:"params"`
	}
	if json.Unmarshal(data, &rpc) != nil {
		return false
	}
	var metaVersion string
	_ = json.Unmarshal(rpc.Params.Meta["io.modelcontextprotocol/protocolVersion"], &metaVersion)
	return strings.TrimSpace(rpc.Params.ProtocolVersion) >= SupportedProtocolVersion ||
		strings.TrimSpace(metaVersion) >= SupportedProtocolVersion
}
