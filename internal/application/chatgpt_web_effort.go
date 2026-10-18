package application

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"time"

	"go.mewis.me/codemcp/internal/idgen"
	"go.mewis.me/codemcp/internal/integrations/browser"
	"go.mewis.me/codemcp/internal/integrations/chatgptweb"
)

func (service *ChatGPTWebService) effortKey(ctx context.Context) (string, error) {
	status, err := service.status(ctx, false)
	if err != nil {
		return "", err
	}
	if status.State != chatgptweb.StateReady {
		return "", errors.New("ChatGPT Web is not ready for effort discovery")
	}
	identity := status.SurfaceProvider + ":" + status.DesktopProfileID
	if status.SurfaceProvider == chatgptweb.SurfaceProviderBrowser {
		_, capability, err := service.capability(ctx)
		if err != nil {
			return "", err
		}
		if capability.Profile == nil {
			return "", errors.New("ChatGPT Web browser profile unavailable")
		}
		identity += ":" + capability.Profile.LocalPath
	}
	return effortIdentityKey(identity), nil
}

func effortIdentityKey(identity string) string {
	hash := sha256.Sum256([]byte(identity))
	return hex.EncodeToString(hash[:])
}

func (service *ChatGPTWebService) EffortLevels(ctx context.Context) (chatgptweb.EffortInventory, error) {
	if service == nil || service.effortStore == nil {
		return chatgptweb.EffortInventory{}, errors.New("ChatGPT Web effort capability service unavailable")
	}
	key, err := service.effortKey(ctx)
	if err != nil {
		return chatgptweb.EffortInventory{}, err
	}
	if cached, ok := service.effortStore.Load(key); ok {
		return cached, nil
	}
	service.effortProbeMu.Lock()
	defer service.effortProbeMu.Unlock()
	if cached, ok := service.effortStore.Load(key); ok {
		return cached, nil
	}
	status, err := service.status(ctx, false)
	if err != nil {
		return chatgptweb.EffortInventory{}, err
	}
	runtime, err := service.AgentBrowserRuntime(ctx, status.MaxAgents)
	if err != nil {
		return chatgptweb.EffortInventory{}, err
	}
	return service.probeEffortRuntime(ctx, runtime, key, service.effortEpoch.Load())
}

func (service *ChatGPTWebService) probeEffortRuntime(ctx context.Context, runtime chatgptweb.AgentBackendRuntime, key string, epoch uint64) (chatgptweb.EffortInventory, error) {
	probeCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
	defer cancel()
	tab, release, err := acquireEffortProbeTab(probeCtx, runtime)
	if err != nil {
		return chatgptweb.EffortInventory{}, err
	}
	defer release(context.Background())
	levels, err := chatgptweb.ProbeEffortInventory(probeCtx, tab)
	if err != nil {
		return chatgptweb.EffortInventory{}, fmt.Errorf("inspect ChatGPT Web effort levels: %w", err)
	}
	if service.effortEpoch.Load() != epoch {
		return chatgptweb.EffortInventory{}, errors.New("ChatGPT Web effort probe invalidated by authentication change")
	}
	if err := service.effortStore.Save(key, levels); err != nil {
		return chatgptweb.EffortInventory{}, err
	}
	return levels, nil
}

func acquireEffortProbeTab(ctx context.Context, runtime chatgptweb.AgentBackendRuntime) (browser.BrowserTab, func(context.Context) error, error) {
	if desktop, ok := runtime.(chatgptweb.DesktopRuntime); ok {
		return desktop.AcquireEffortProbe(ctx)
	}
	key, err := idgen.New("probe", 8)
	if err != nil {
		return nil, nil, err
	}
	lease, err := runtime.Acquire(ctx, key)
	if err != nil {
		return nil, nil, err
	}
	tab, ok := runtime.Tab(lease.AgentID)
	if !ok || tab == nil {
		_ = runtime.Release(context.Background(), lease.AgentID)
		return nil, nil, errors.New("ChatGPT Web effort probe tab unavailable")
	}
	return tab, func(releaseCtx context.Context) error { return runtime.Release(releaseCtx, lease.AgentID) }, nil
}
