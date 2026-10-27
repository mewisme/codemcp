package cli

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	cftunnel "go.mewis.me/cf-tunnel"

	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/secretstore"
)

type cloudflareTunnel interface {
	PublicURL() string
	TunnelID() string
	WaitUntilReady(context.Context) error
	Wait() error
}

type cloudflareIngress struct {
	cancel         context.CancelFunc
	wg             sync.WaitGroup
	mu             sync.RWMutex
	quickReady     bool
	managedReady   bool
	quickStopped   bool
	managedStopped bool
	urls           []string
	ids            []string
	managedURL     string
	warnings       []error
}

type cloudflareStarter func(context.Context, cftunnel.Config) (cloudflareTunnel, error)

func startCloudflareIngress(ctx context.Context, cfg config.Config, handler http.Handler, errCh chan<- error) (*cloudflareIngress, error) {
	return startCloudflareIngressWith(ctx, cfg, handler, errCh, func(ctx context.Context, cfg cftunnel.Config) (cloudflareTunnel, error) {
		return cftunnel.Start(ctx, cfg)
	})
}

func startCloudflareIngressWith(ctx context.Context, cfg config.Config, handler http.Handler, errCh chan<- error, start cloudflareStarter) (*cloudflareIngress, error) {
	if err := config.ValidateCloudflare(cfg); err != nil {
		return nil, err
	}
	if ctx == nil || handler == nil || errCh == nil || start == nil {
		return nil, errors.New("cloudflare ingress requires context, MCP handler, error channel and tunnel starter")
	}
	ownedCtx, cancel := context.WithCancel(ctx)
	ingress := &cloudflareIngress{cancel: cancel}
	failures := make([]error, 0, 2)
	connect := func(options cftunnel.Config, isManaged bool) (cloudflareTunnel, error) {
		started, err := start(ownedCtx, options)
		if err != nil {
			return nil, err
		}
		readyCtx, readyCancel := context.WithTimeout(ownedCtx, 45*time.Second)
		err = started.WaitUntilReady(readyCtx)
		readyCancel()
		if err != nil {
			return nil, err
		}
		ingress.wg.Add(1)
		go func() {
			defer ingress.wg.Done()
			defer func() {
				ingress.mu.Lock()
				if isManaged {
					ingress.managedReady = false
					ingress.managedStopped = true
				} else {
					ingress.quickReady = false
					ingress.quickStopped = true
				}
				ingress.mu.Unlock()
			}()
			if err := started.Wait(); err != nil && ownedCtx.Err() == nil {
				select {
				case errCh <- fmt.Errorf("cloudflare ingress stopped: %w", err):
				case <-ownedCtx.Done():
				}
			} else if ownedCtx.Err() == nil {
				select {
				case errCh <- errors.New("cloudflare ingress stopped unexpectedly"):
				case <-ownedCtx.Done():
				}
			}
		}()
		return started, nil
	}
	if cfg.Integrations.Cloudflare.Quick.Enabled {
		quick, err := connect(cftunnel.Config{Handler: handler}, false)
		if err != nil {
			failures = append(failures, fmt.Errorf("start Cloudflare Quick MCP ingress: %w", err))
		} else {
			if value := safeCloudflareURL(quick.PublicURL()); value != "" {
				ingress.urls = append(ingress.urls, value)
				ingress.mu.Lock()
				ingress.quickReady = !ingress.quickStopped
				ingress.mu.Unlock()
			}
		}
	}
	if cfg.Integrations.Cloudflare.Managed.Enabled {
		name := cfg.Integrations.Cloudflare.Managed.TokenEnv
		token, tokenErr := secretstore.New(config.RootPath()).GetOrImportEnvironment(config.CloudflareManagedSecretName, name, func(value string) error {
			_, err := cftunnel.ParseToken(value)
			return err
		})
		switch {
		case tokenErr != nil:
			failures = append(failures, fmt.Errorf("load Cloudflare managed connector secret: %w", tokenErr))
		default:
			if _, err := cftunnel.ParseToken(token); err != nil {
				failures = append(failures, errors.New("cloudflare managed token format is invalid"))
			} else if managed, err := connect(cftunnel.Config{Token: token, Handler: handler}, true); err != nil {
				failures = append(failures, errors.New("cloudflare managed connector failed to start or become ready"))
			} else {
				ingress.ids = append(ingress.ids, managed.TunnelID())
				ingress.managedURL = safeCloudflareURL(managed.PublicURL())
				ingress.mu.Lock()
				ingress.managedReady = !ingress.managedStopped
				ingress.mu.Unlock()
			}
		}
	}
	if len(ingress.urls)+len(ingress.ids) == 0 && len(failures) != 0 {
		ingress.Shutdown()
		return nil, errors.Join(failures...)
	}
	ingress.warnings = failures
	return ingress, nil
}

func safeCloudflareURL(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil {
		return ""
	}
	return "https://" + u.Host + "/mcp"
}

func (ingress *cloudflareIngress) endpoints() (string, string, string) {
	if ingress == nil {
		return "", "", ""
	}
	ingress.mu.RLock()
	defer ingress.mu.RUnlock()
	var quick, managed, managedURL string
	if ingress.quickReady && len(ingress.urls) > 0 {
		quick = ingress.urls[0]
	}
	if ingress.managedReady {
		if len(ingress.ids) > 0 {
			managed = ingress.ids[0]
		}
		managedURL = ingress.managedURL
	}
	return quick, managed, managedURL
}

func (ingress *cloudflareIngress) Shutdown() {
	if ingress == nil {
		return
	}
	ingress.cancel()
	ingress.wg.Wait()
	ingress.mu.Lock()
	ingress.quickReady = false
	ingress.managedReady = false
	ingress.mu.Unlock()
}

func cloudflareIngressConfigEqual(a, b config.Config) bool {
	return a.Integrations.Cloudflare.Quick == b.Integrations.Cloudflare.Quick &&
		a.Integrations.Cloudflare.Managed == b.Integrations.Cloudflare.Managed
}
