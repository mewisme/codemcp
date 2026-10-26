package mcp

import (
	"errors"
	"net/http"
	"strings"
	"time"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"
)

// CompatibleHandler serves the standard MCP Streamable HTTP protocol alongside
// CodeMCP's extended HTTP protocol. Extended requests explicitly identify
// themselves with the mirrored method/protocol headers. Standard MCP clients
// (including Codex) use initialize and must reach the SDK protocol handler.
func (h *HTTPRuntime) CompatibleHandler() (http.Handler, error) {
	if h == nil || h.Server == nil || h.Server.Tools == nil {
		return nil, errors.New("HTTP MCP runtime is unavailable")
	}
	h.sdkOnce.Do(func() {
		h.sdkServer, h.sdkErr = NewSDKServerWithProfileAuth(h.Server.Tools, "http", "", "", h.Server.Profile, h.Server.AuthRequirements...)
		if h.sdkErr != nil {
			return
		}
		h.sdkHandler = sdkmcp.NewStreamableHTTPHandler(func(*http.Request) *sdkmcp.Server {
			return h.sdkServer.Server
		}, &sdkmcp.StreamableHTTPOptions{
			Stateless:                    true,
			SessionTimeout:               30 * time.Minute,
			PropagateRequestCancellation: true,
		})
	})
	if h.sdkErr != nil {
		return nil, h.sdkErr
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if hasCodeMCPExtendedHeaders(r.Header) {
			h.ServeHTTP(w, r)
			return
		}
		h.sdkHandler.ServeHTTP(w, r)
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
