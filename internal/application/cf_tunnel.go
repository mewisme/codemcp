package application

import (
	"context"
	"errors"
	"net/url"
	"strings"

	"go.mewis.me/codemcp/internal/capability"
	"go.mewis.me/codemcp/internal/config"
	"go.mewis.me/codemcp/internal/integrations/cftunnel"
	runtimecontrol "go.mewis.me/codemcp/internal/runtime/control"
	tracepkg "go.mewis.me/codemcp/internal/trace"
)

type CFTunnelAssetManager interface {
	Status() (cftunnel.Status, error)
	Probe(context.Context) (cftunnel.ProbeResult, error)
	Install(context.Context) (cftunnel.InstallResult, error)
	Update(context.Context) (cftunnel.InstallResult, error)
	Remove() (cftunnel.RemoveResult, error)
	ResolvePath() (string, error)
}

type CFTunnelService struct {
	manager    CFTunnelAssetManager
	LoadConfig func() (config.Config, error)
}

type cfTunnelStatusDetail struct {
	cftunnel.Status
	CloudflareManagedURL string `json:"cloudflare_managed_url,omitempty"`
}

func NewCFTunnelService() *CFTunnelService {
	return NewCFTunnelServiceWithManager(cftunnel.New(cftunnel.Options{}))
}

func NewCFTunnelServiceWithManager(manager CFTunnelAssetManager) *CFTunnelService {
	return &CFTunnelService{manager: manager, LoadConfig: config.Load}
}

func (service *CFTunnelService) Status(ctx context.Context) (cftunnel.Status, error) {
	detail, err := service.statusDetail(ctx)
	return detail.Status, err
}

func (service *CFTunnelService) statusDetail(ctx context.Context) (cfTunnelStatusDetail, error) {
	if service == nil || service.manager == nil {
		return cfTunnelStatusDetail{}, errors.New("cf-tunnel service is unavailable")
	}
	status, err := service.manager.Status()
	if err != nil {
		return cfTunnelRuntimeStatus(status, nil), err
	}
	runtime, err := runtimecontrol.RequestStatusAt(ctx, config.RootPath())
	if err != nil {
		return cfTunnelRuntimeStatus(status, nil), nil
	}
	return cfTunnelRuntimeStatus(status, &runtime), nil
}

func cfTunnelRuntimeStatus(status cftunnel.Status, runtime *runtimecontrol.RuntimeStatus) cfTunnelStatusDetail {
	status.CloudflareQuickURL, status.CloudflareManagedID, status.CloudflareManagedHost = "", "", ""
	detail := cfTunnelStatusDetail{Status: status}
	if runtime == nil || runtime.Starting || runtime.Lifecycle != "ready" || runtime.RunID == "" {
		return detail
	}
	detail.CloudflareQuickURL = cfHTTPSURL(runtime.CloudflareQuickURL)
	detail.CloudflareManagedID = strings.TrimSpace(runtime.CloudflareManagedID)
	detail.CloudflareManagedHost = cfHTTPSHost(runtime.CloudflareManagedHost)
	detail.CloudflareManagedURL = cfHTTPSURL(runtime.CloudflareManagedURL)
	return detail
}

func cfHTTPSURL(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || u.Fragment != "" || u.RawQuery != "" || u.Port() != "" {
		return ""
	}
	return u.String()
}

func cfHTTPSHost(raw string) string {
	host := strings.TrimSpace(raw)
	if host == "" || strings.ContainsAny(host, "/:@?#\\ ") {
		return ""
	}
	if cfHTTPSURL("https://"+host) == "" {
		return ""
	}
	return host
}

func (service *CFTunnelService) Probe(ctx context.Context) (cftunnel.ProbeResult, error) {
	span := tracepkg.Start(ctx, "INTEGRATION", "integration.cf.probe", "Probing Cloudflare Quick Tunnel")
	if service == nil || service.manager == nil {
		err := errors.New("cf-tunnel service is unavailable")
		span.Fail(err)
		return cftunnel.ProbeResult{}, err
	}
	result, err := service.manager.Probe(ctx)
	span.Finish(err)
	return result, err
}

func (service *CFTunnelService) Install(ctx context.Context) (cftunnel.InstallResult, error) {
	return cftunnel.InstallResult{}, cftunnel.ErrLinkedLibrary
}

func (service *CFTunnelService) EnsureAvailable(ctx context.Context, values ...IntegrationEnsureOptions) (IntegrationEnsureResult, error) {
	options := integrationEnsureOptions(values)
	options.Observe = traceIntegrationEnsureObserver(ctx, options.Observe)
	result := IntegrationEnsureResult{Integration: "cf-tunnel", Retry: "rebuild CodeMCP with go.mewis.me/cf-tunnel"}
	if service == nil || service.LoadConfig == nil {
		result.State, result.Detail = "failed", "cf-tunnel config loader is unavailable"
		return result, errors.New(result.Detail)
	}
	cfg, err := service.LoadConfig()
	if err != nil {
		result.State, result.Detail = "failed", err.Error()
		return result, err
	}
	if !cfg.Telegram.Enabled || !cfg.Telegram.LogsMiniApp.Enabled {
		result.State, result.Detail = "skipped", "Telegram Logs Mini App is disabled"
		emitIntegrationEnsureEvent(options.Observe, "cf-tunnel", "check", "skipped", result.Detail)
		return result, nil
	}
	emitIntegrationEnsureEvent(options.Observe, "cf-tunnel", "check", "running", "checking linked Go library")
	status, err := service.Status(ctx)
	result.Source = string(status.Source)
	if err != nil {
		result.State, result.Detail = "failed", err.Error()
		emitIntegrationEnsureEvent(options.Observe, "cf-tunnel", "check", "failed", result.Detail)
		return result, err
	}
	if status.Verified && status.Source == cftunnel.SourceLinked {
		result.State = "available"
		emitIntegrationEnsureEvent(options.Observe, "cf-tunnel", "check", "success", "linked Go library available")
		return result, nil
	}
	result.State, result.Detail = "unavailable", "cf-tunnel Go library is not linked into this build"
	emitIntegrationEnsureEvent(options.Observe, "cf-tunnel", "check", "unavailable", result.Detail)
	return result, nil
}

func (service *CFTunnelService) Update(ctx context.Context) (cftunnel.InstallResult, error) {
	return cftunnel.InstallResult{}, cftunnel.ErrLinkedLibrary
}

func (service *CFTunnelService) Remove(context.Context) (cftunnel.RemoveResult, error) {
	return cftunnel.RemoveResult{}, cftunnel.ErrLinkedLibrary
}

func (service *CFTunnelService) ResolvePath() (string, error) {
	return "", cftunnel.ErrLinkedLibrary
}

func BindCFTunnelOperations(dispatcher *Dispatcher, service *CFTunnelService) error {
	if dispatcher == nil {
		return errors.New("operation dispatcher is nil")
	}
	if service == nil {
		service = NewCFTunnelService()
	}
	bindings := []struct {
		id      capability.ID
		handler OperationHandler
	}{
		{capability.IntegrationCFStatus, func(ctx context.Context, _ any) (any, error) { return service.statusDetail(ctx) }},
		{capability.IntegrationCFProbe, func(ctx context.Context, _ any) (any, error) { return service.Probe(ctx) }},
		{capability.IntegrationCFInstall, func(ctx context.Context, _ any) (any, error) { return service.Install(ctx) }},
		{capability.IntegrationCFUpdate, func(ctx context.Context, _ any) (any, error) { return service.Update(ctx) }},
		{capability.IntegrationCFRemove, func(ctx context.Context, _ any) (any, error) { return service.Remove(ctx) }},
	}
	for _, binding := range bindings {
		if err := dispatcher.Register(binding.id, binding.handler); err != nil {
			return err
		}
	}
	return nil
}
