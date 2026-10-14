package outboundpolicy

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

type Options struct {
	AllowPrivate   bool
	TrustedOrigins []string
	LookupIPAddr   func(ctx context.Context, host string) ([]net.IPAddr, error)
	// Short-lived OAuth clients should not leave isolated transport pools idle.
	DisableKeepAlives bool
}

func IsPublicIP(ip net.IP) bool {
	return ip != nil && !ip.IsLoopback() && !ip.IsPrivate() && !ip.IsLinkLocalUnicast() && !ip.IsLinkLocalMulticast() && !ip.IsUnspecified() && !ip.IsMulticast()
}

func SameOrigin(value *url.URL, raw string) bool {
	trusted, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || trusted.Host == "" {
		return false
	}
	return strings.EqualFold(value.Scheme, trusted.Scheme) && strings.EqualFold(value.Hostname(), trusted.Hostname()) && EffectivePort(value) == EffectivePort(trusted)
}

func EffectivePort(value *url.URL) string {
	if port := value.Port(); port != "" {
		return port
	}
	if value.Scheme == "https" {
		return "443"
	}
	if value.Scheme == "http" {
		return "80"
	}
	return ""
}

func ParseHTTPURL(raw string) (*url.URL, error) {
	value, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || value.Host == "" || (value.Scheme != "http" && value.Scheme != "https") || value.User != nil {
		return nil, fmt.Errorf("invalid HTTP URL: %q", raw)
	}
	return value, nil
}

func ValidateURL(ctx context.Context, raw string, opts Options) error {
	value, err := ParseHTTPURL(raw)
	if err != nil {
		return err
	}
	for _, trusted := range opts.TrustedOrigins {
		if SameOrigin(value, trusted) {
			return nil
		}
	}
	if len(opts.TrustedOrigins) > 0 {
		if value.Scheme != "https" {
			return errors.New("server-advertised OAuth URLs outside the configured server origin must use HTTPS")
		}
		return validateResolvedHost(ctx, value.Hostname(), opts, true, "server-advertised OAuth")
	}

	host := value.Hostname()
	loopback := isLoopbackHost(host)
	if opts.AllowPrivate {
		if value.Scheme == "http" && !loopback {
			return errors.New("upstream URL must use HTTPS unless the host is loopback")
		}
		if loopback || isPrivateOrLinkLocalHost(ctx, opts, host) {
			return nil
		}
		return validateResolvedHost(ctx, host, opts, false, "upstream")
	}

	if value.Scheme != "https" {
		return errors.New("upstream URL must use HTTPS unless the host is loopback")
	}
	if loopback {
		return errors.New("upstream URL targets loopback; set allow_private_network to permit")
	}
	return validateResolvedHost(ctx, host, opts, true, "upstream")
}

func validateResolvedHost(ctx context.Context, host string, opts Options, rejectNonPublic bool, label string) error {
	if ip := net.ParseIP(host); ip != nil {
		if rejectNonPublic && !IsPublicIP(ip) {
			return fmt.Errorf("%s URL uses non-public address %s", label, ip)
		}
		return nil
	}
	if strings.EqualFold(host, "localhost") {
		if rejectNonPublic {
			return fmt.Errorf("%s URL resolves to localhost", label)
		}
		return nil
	}
	addresses, err := lookupIPAddr(ctx, opts, host)
	if err != nil {
		return fmt.Errorf("resolve %s host %s: %w", label, host, err)
	}
	if len(addresses) == 0 {
		return fmt.Errorf("%s host %s resolved to no addresses", label, host)
	}
	if !rejectNonPublic {
		return nil
	}
	for _, address := range addresses {
		if !IsPublicIP(address.IP) {
			return fmt.Errorf("%s host %s resolves to non-public address %s", label, host, address.IP)
		}
	}
	return nil
}

func isPrivateOrLinkLocalHost(ctx context.Context, opts Options, host string) bool {
	if ip := net.ParseIP(host); ip != nil {
		return !IsPublicIP(ip)
	}
	addresses, err := lookupIPAddr(ctx, opts, host)
	if err != nil || len(addresses) == 0 {
		return false
	}
	for _, address := range addresses {
		if !IsPublicIP(address.IP) {
			return true
		}
	}
	return false
}

func lookupIPAddr(ctx context.Context, opts Options, host string) ([]net.IPAddr, error) {
	if opts.LookupIPAddr != nil {
		return opts.LookupIPAddr(ctx, host)
	}
	return net.DefaultResolver.LookupIPAddr(ctx, host)
}

func isLoopbackHost(host string) bool {
	if strings.EqualFold(host, "localhost") {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

// trustedDialTarget identifies only the explicitly configured server origin.
// OAuth metadata may redirect to other hosts, but cannot make those hosts trusted.
func trustedDialTarget(host, port string, opts Options) bool {
	for _, raw := range opts.TrustedOrigins {
		value, err := ParseHTTPURL(raw)
		if err == nil && strings.EqualFold(value.Hostname(), host) && EffectivePort(value) == port {
			return true
		}
	}
	return false
}

// resolveDialIPs resolves and checks the *same* addresses later used for the
// connection. Preflight URL validation alone is susceptible to DNS changes.
func resolveDialIPs(ctx context.Context, address string, opts Options) ([]net.IP, string, error) {
	host, port, err := net.SplitHostPort(address)
	if err != nil {
		return nil, "", fmt.Errorf("invalid outbound dial address: %w", err)
	}
	allowPrivate := opts.AllowPrivate || trustedDialTarget(host, port, opts)
	var addresses []net.IPAddr
	if ip := net.ParseIP(host); ip != nil {
		addresses = []net.IPAddr{{IP: ip}}
	} else {
		addresses, err = lookupIPAddr(ctx, opts, host)
		if err != nil {
			return nil, "", fmt.Errorf("resolve outbound host %s: %w", host, err)
		}
	}
	if len(addresses) == 0 {
		return nil, "", fmt.Errorf("outbound host %s resolved to no addresses", host)
	}
	ips := make([]net.IP, 0, len(addresses))
	for _, candidate := range addresses {
		if candidate.IP == nil || (!allowPrivate && !IsPublicIP(candidate.IP)) {
			return nil, "", fmt.Errorf("refusing dial to non-public address for host %s", host)
		}
		ips = append(ips, candidate.IP)
	}
	return ips, port, nil
}

func dialValidated(ctx context.Context, network, address string, opts Options, dial func(context.Context, string, string) (net.Conn, error)) (net.Conn, error) {
	ips, port, err := resolveDialIPs(ctx, address, opts)
	if err != nil {
		return nil, err
	}
	var lastErr error
	for _, ip := range ips {
		// Keep DNS validation and connection destination bound to the same IP.
		conn, dialErr := dial(ctx, network, net.JoinHostPort(ip.String(), port))
		if dialErr == nil {
			return conn, nil
		}
		lastErr = dialErr
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
	}
	return nil, lastErr
}

type validatingTransport struct {
	base http.RoundTripper
	opts Options
}

func (t validatingTransport) RoundTrip(request *http.Request) (*http.Response, error) {
	if err := ValidateURL(request.Context(), request.URL.String(), t.opts); err != nil {
		return nil, fmt.Errorf("outbound URL denied: %w", err)
	}
	return t.base.RoundTrip(request)
}

// NewHTTPClient builds a client with redirect/dial SSRF checks. Timeout stays 0 for long-lived MCP streams.
func NewHTTPClient(opts Options) *http.Client {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	// ProxyFromEnvironment makes DialContext see the proxy's address instead
	// of the requested URL host, bypassing destination validation via CONNECT.
	// Protected requests require direct connections unless an independently
	// audited proxy configuration is explicitly introduced.
	transport.Proxy = nil
	transport.DisableKeepAlives = opts.DisableKeepAlives
	dialer := &net.Dialer{Timeout: 30 * time.Second, KeepAlive: 30 * time.Second}
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		return dialValidated(ctx, network, address, opts, dialer.DialContext)
	}
	return &http.Client{
		Transport: validatingTransport{base: transport, opts: opts},
		CheckRedirect: func(request *http.Request, via []*http.Request) error {
			if len(via) >= 10 {
				return errors.New("stopped after 10 redirects")
			}
			if err := ValidateURL(request.Context(), request.URL.String(), opts); err != nil {
				return fmt.Errorf("redirect denied: %w", err)
			}
			return nil
		},
	}
}
