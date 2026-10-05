package notification

import (
	"context"
	"encoding/json"
	"errors"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"go.mewis.me/codemcp/internal/capability"
)

var (
	ErrProviderUnavailable  = errors.New("notification provider is unavailable")
	ErrProviderDisconnected = errors.New("notification provider is disconnected")
)

const (
	DeepLinkApprovals   = "approvals"
	DeepLinkCompletions = "completions"
	DeepLinkProcesses   = "processes"
)

type LauncherDeepLink struct {
	View        string `json:"view"`
	WorkspaceID string `json:"workspace_id,omitempty"`
	ResourceID  string `json:"resource_id,omitempty"`
}

type LauncherAction struct {
	ID        string          `json:"id"`
	Label     string          `json:"label"`
	Operation capability.ID   `json:"operation"`
	Input     json.RawMessage `json:"input,omitempty"`
}

type LauncherNotification struct {
	ID        string            `json:"id"`
	Kind      Kind              `json:"kind"`
	Title     string            `json:"title"`
	Body      string            `json:"body"`
	Timestamp string            `json:"timestamp"`
	DeepLink  *LauncherDeepLink `json:"deep_link,omitempty"`
	Actions   []LauncherAction  `json:"actions,omitempty"`
}

type LauncherNotifier interface {
	Available() bool
	Notify(context.Context, LauncherNotification) error
}

type DesktopProvider struct {
	launcherMu sync.RWMutex
	launcher   LauncherNotifier
	goos       string
	lookPath   func(string) (string, error)
	run        func(context.Context, string, ...string) error
}

func NewDesktopProvider() *DesktopProvider {
	return &DesktopProvider{
		goos:     runtime.GOOS,
		lookPath: exec.LookPath,
		run: func(ctx context.Context, name string, args ...string) error {
			return exec.CommandContext(ctx, name, args...).Run()
		},
	}
}

func NewDesktopProviderWithLauncher(launcher LauncherNotifier) *DesktopProvider {
	provider := NewDesktopProvider()
	provider.SetLauncher(launcher)
	return provider
}

func (p *DesktopProvider) SetLauncher(launcher LauncherNotifier) {
	if p == nil {
		return
	}
	p.launcherMu.Lock()
	p.launcher = launcher
	p.launcherMu.Unlock()
}

func (p *DesktopProvider) launcherSnapshot() LauncherNotifier {
	if p == nil {
		return nil
	}
	p.launcherMu.RLock()
	defer p.launcherMu.RUnlock()
	return p.launcher
}

func (p *DesktopProvider) Name() string { return ProviderDesktop }

func (p *DesktopProvider) Available() bool {
	if p == nil {
		return false
	}
	if launcher := p.launcherSnapshot(); launcher != nil && launcher.Available() {
		return true
	}
	return p.shellAvailable()
}

func (p *DesktopProvider) shellAvailable() bool {
	if p == nil {
		return false
	}
	name, _, ok := desktopCommand(p.goos, Message{})
	if !ok {
		return false
	}
	_, err := p.lookPath(name)
	return err == nil
}

func (p *DesktopProvider) Notify(ctx context.Context, message Message) error {
	if p == nil {
		return ErrProviderUnavailable
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if launcher := p.launcherSnapshot(); launcher != nil && launcher.Available() {
		projected := projectLauncherNotification(message)
		if err := launcher.Notify(ctx, projected); err == nil {
			return nil
		} else if !errors.Is(err, ErrProviderDisconnected) || !p.shellAvailable() {
			return err
		}
	}
	return p.notifyShell(ctx, message)
}

func (p *DesktopProvider) notifyShell(ctx context.Context, message Message) error {
	if p == nil {
		return ErrProviderUnavailable
	}
	name, args, ok := desktopCommand(p.goos, message)
	if !ok {
		return ErrProviderUnavailable
	}
	path, err := p.lookPath(name)
	if err != nil {
		return ErrProviderUnavailable
	}
	return p.run(ctx, path, args...)
}

func projectLauncherNotification(message Message) LauncherNotification {
	result := LauncherNotification{
		ID:        notificationText(message.ID),
		Kind:      message.Kind,
		Title:     notificationText(message.Title),
		Body:      notificationText(message.Body),
		Timestamp: message.Timestamp.UTC().Format(time.RFC3339Nano),
	}
	if message.Timestamp.IsZero() {
		result.Timestamp = ""
	}
	workspaceID := notificationText(message.WorkspaceID)
	switch {
	case strings.TrimSpace(message.RequestID) != "":
		requestID := notificationText(message.RequestID)
		result.DeepLink = &LauncherDeepLink{View: DeepLinkApprovals, WorkspaceID: workspaceID, ResourceID: requestID}
		for _, action := range message.Actions {
			projected, ok := projectApprovalAction(action, requestID)
			if ok {
				result.Actions = append(result.Actions, projected)
			}
		}
	case strings.TrimSpace(message.CompletionID) != "":
		result.DeepLink = &LauncherDeepLink{View: DeepLinkCompletions, WorkspaceID: workspaceID, ResourceID: notificationText(message.CompletionID)}
	case strings.TrimSpace(message.ProcessID) != "":
		result.DeepLink = &LauncherDeepLink{View: DeepLinkProcesses, WorkspaceID: workspaceID, ResourceID: notificationText(message.ProcessID)}
	}
	return result
}

func projectApprovalAction(action Action, requestID string) (LauncherAction, bool) {
	requestID = notificationText(requestID)
	if requestID == "" {
		return LauncherAction{}, false
	}
	operation := capability.ID("")
	switch strings.TrimSpace(action.ID) {
	case "view":
		operation = capability.RequestView
	case "approve":
		operation = capability.RequestApprove
	case "deny":
		operation = capability.RequestDeny
	default:
		return LauncherAction{}, false
	}
	input, err := json.Marshal(map[string]string{"ID": requestID})
	if err != nil {
		return LauncherAction{}, false
	}
	return LauncherAction{
		ID: strings.TrimSpace(action.ID), Label: notificationText(action.Label), Operation: operation, Input: input,
	}, true
}

func desktopCommand(goos string, message Message) (string, []string, bool) {
	title := strings.TrimSpace(message.Title)
	body := strings.TrimSpace(message.Body)
	switch goos {
	case "linux":
		return "notify-send", []string{"--app-name", "CodeMCP", title, body}, true
	case "darwin":
		script := "display notification " + strconv.Quote(body) + " with title " + strconv.Quote(title)
		return "osascript", []string{"-e", script}, true
	default:
		return "", nil, false
	}
}
