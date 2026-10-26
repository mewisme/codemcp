package cli

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	cftunnel "go.mewis.me/cf-tunnel"
	"go.mewis.me/codemcp/internal/config"
)

type cloudflareTunnel interface {
	PublicURL() string
	TunnelID() string
	WaitUntilReady(context.Context) error
	Wait() error
}

type cloudflareIngress struct {
	cancel   context.CancelFunc
	wg       sync.WaitGroup
	urls     []string
	ids      []string
	warnings []error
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
		return nil, errors.New("Cloudflare ingress requires context, MCP handler, error channel and tunnel starter")
	}
	ownedCtx, cancel := context.WithCancel(ctx)
	ingress := &cloudflareIngress{cancel: cancel}
	failures := make([]error, 0, 2)
	connect := func(options cftunnel.Config) (cloudflareTunnel, error) {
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
			if err := started.Wait(); err != nil && ownedCtx.Err() == nil {
				select {
				case errCh <- fmt.Errorf("Cloudflare ingress stopped: %w", err):
				case <-ownedCtx.Done():
				}
			} else if ownedCtx.Err() == nil {
				select {
				case errCh <- errors.New("Cloudflare ingress stopped unexpectedly"):
				case <-ownedCtx.Done():
				}
			}
		}()
		return started, nil
	}
	if cfg.Integrations.Cloudflare.Quick.Enabled {
		quick, err := connect(cftunnel.Config{Handler: handler})
		if err != nil {
			failures = append(failures, fmt.Errorf("start Cloudflare Quick MCP ingress: %w", err))
		} else {
			ingress.urls = append(ingress.urls, quick.PublicURL())
		}
	}
	if cfg.Integrations.Cloudflare.Managed.Enabled {
		name := cfg.Integrations.Cloudflare.Managed.TokenEnv
		token := strings.TrimSpace(os.Getenv(name))
		switch {
		case token == "":
			failures = append(failures, fmt.Errorf("Cloudflare managed token environment variable %s is unset", name))
		default:
			if _, err := cftunnel.ParseToken(token); err != nil {
				failures = append(failures, errors.New("Cloudflare managed token format is invalid"))
			} else if managed, err := connect(cftunnel.Config{Token: token, Handler: handler}); err != nil {
				failures = append(failures, errors.New("Cloudflare managed connector failed to start or become ready"))
			} else {
				ingress.ids = append(ingress.ids, managed.TunnelID())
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

func (ingress *cloudflareIngress) Shutdown() {
	if ingress == nil {
		return
	}
	ingress.cancel()
	ingress.wg.Wait()
}

func cloudflareConfigEqual(a, b config.Config) bool {
	return a.Integrations.Cloudflare == b.Integrations.Cloudflare
}
