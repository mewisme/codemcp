package oauth

import (
	"context"
	"errors"
	"fmt"
	"net/http"

	"go.mewis.me/codemcp/internal/outboundpolicy"
)

func (s *Store) clientForTargets(trustedOrigins ...string) *http.Client {
	// The first origin is the configured MCP server. An OAuth issuer appearing
	// later in discovery may be server-advertised and must not acquire private
	// network privileges merely because it was previously checked by DNS.
	trustedOrigins = configuredServerOrigin(trustedOrigins)
	if !s.customClient {
		// The default OAuth HTTP client must check the address actually dialed.
		// The configured MCP server origin is scoped to this OAuth flow;
		// redirects to unrelated origins retain the public-network policy.
		client := outboundpolicy.NewHTTPClient(outboundpolicy.Options{
			TrustedOrigins:    append([]string(nil), trustedOrigins...),
			DisableKeepAlives: true,
		})
		client.Timeout = s.client.Timeout
		return client
	}
	// Explicitly injected clients retain their transports (e.g. local test TLS
	// fixtures), while redirect URL checks still apply. Only the production
	// path above guarantees socket-level egress enforcement.
	client := *s.client
	previous := client.CheckRedirect
	client.CheckRedirect = func(request *http.Request, via []*http.Request) error {
		if err := validateOutboundURL(request.Context(), request.URL.String(), trustedOrigins...); err != nil {
			return fmt.Errorf("OAuth redirect denied: %w", err)
		}
		if previous != nil {
			return previous(request, via)
		}
		if len(via) >= 10 {
			return errors.New("stopped after 10 redirects")
		}
		return nil
	}
	return &client
}

func validateOutboundURL(ctx context.Context, raw string, trustedOrigins ...string) error {
	return outboundpolicy.ValidateURL(ctx, raw, outboundpolicy.Options{
		TrustedOrigins: configuredServerOrigin(trustedOrigins),
	})
}

func configuredServerOrigin(origins []string) []string {
	if len(origins) == 0 {
		return nil
	}
	return []string{origins[0]}
}
