package notification

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"go.mewis.me/codemcp/internal/capability"
)

type fakeLauncherNotifier struct {
	available bool
	err       error
	messages  []LauncherNotification
}

func (p *fakeLauncherNotifier) Available() bool { return p != nil && p.available }
func (p *fakeLauncherNotifier) Notify(_ context.Context, message LauncherNotification) error {
	p.messages = append(p.messages, message)
	return p.err
}

func TestShellCommandUsesArgumentBoundaries(t *testing.T) {
	message := Message{Title: `Title "quoted"`, Body: `body $(touch nope); rm -rf /`}
	name, args, ok := shellCommand("linux", message)
	if !ok || name != "notify-send" || len(args) != 4 ||
		args[0] != "--app-name" || args[1] != "CodeMCP" ||
		args[2] != message.Title || args[3] != message.Body {
		t.Fatalf("linux command=%q args=%#v ok=%t", name, args, ok)
	}
	name, args, ok = shellCommand("darwin", message)
	if !ok || name != "osascript" || len(args) != 2 || args[0] != "-e" {
		t.Fatalf("darwin command=%q args=%#v ok=%t", name, args, ok)
	}
	if !strings.Contains(args[1], "display notification") || !strings.Contains(args[1], "with title") {
		t.Fatalf("darwin script=%q", args[1])
	}
	name, args, ok = shellCommand("windows", message)
	if !ok || name != "powershell.exe" || len(args) != 5 ||
		args[0] != "-NoProfile" || args[1] != "-NonInteractive" ||
		args[2] != "-STA" || args[3] != "-Command" {
		t.Fatalf("windows command=%q args=%#v ok=%t", name, args, ok)
	}
	if strings.Contains(args[4], message.Title) || strings.Contains(args[4], message.Body) {
		t.Fatalf("untrusted message interpolated into PowerShell script: %q", args[4])
	}
	for _, field := range []string{message.Title, message.Body} {
		if !strings.Contains(args[4], base64.StdEncoding.EncodeToString([]byte(field))) {
			t.Fatalf("PowerShell command does not encode field %q", field)
		}
	}
	if _, _, ok := shellCommand("plan9", message); ok {
		t.Fatal("unsupported shell host OS reported available")
	}
}

func TestDesktopAndShellProvidersRouteIndependently(t *testing.T) {
	launcher := &fakeLauncherNotifier{available: true}
	desktop := NewDesktopProviderWithLauncher(launcher)
	shell := NewShellProvider()
	shell.goos = "linux"
	shell.wsl = false
	shell.lookPath = func(name string) (string, error) {
		if name != "notify-send" {
			t.Fatalf("unexpected executable lookup %q", name)
		}
		return "/usr/bin/notify-send", nil
	}
	shellCalls := 0
	shell.run = func(_ context.Context, name string, args ...string) error {
		shellCalls++
		if name != "/usr/bin/notify-send" || len(args) != 4 {
			t.Fatalf("shell name=%q args=%#v", name, args)
		}
		return nil
	}
	message := Message{ID: "completion:cmp_1", Kind: Kind("completion.accepted"), Title: "Done", Body: "Finished", CompletionID: "cmp_1", Timestamp: time.Now().UTC()}
	if err := desktop.Notify(t.Context(), message); err != nil {
		t.Fatal(err)
	}
	if err := shell.Notify(t.Context(), message); err != nil {
		t.Fatal(err)
	}
	if len(launcher.messages) != 1 || shellCalls != 1 || !desktop.Available() || !shell.Available() {
		t.Fatalf("launcher=%d shell=%d", len(launcher.messages), shellCalls)
	}
	launcher.err = ErrProviderDisconnected
	if err := desktop.Notify(t.Context(), message); !errors.Is(err, ErrProviderDisconnected) {
		t.Fatalf("desktop error=%v", err)
	}
	launcher.available = false
	if desktop.Available() || !shell.Available() {
		t.Fatal("Shell availability must not depend on Desktop connection")
	}
	if err := shell.Notify(t.Context(), message); err != nil {
		t.Fatal(err)
	}
	if shellCalls != 2 {
		t.Fatalf("shell calls=%d", shellCalls)
	}
}

func TestShellProviderChecksPolicyImmediatelyBeforeHostCommand(t *testing.T) {
	allowed := true
	shell := NewShellProviderWithPolicy(func(Message) bool { return allowed })
	shell.goos, shell.wsl = "linux", true
	shell.lookPath = func(name string) (string, error) {
		if name != "powershell.exe" {
			t.Fatalf("expected Windows host PowerShell from WSL, got %s", name)
		}
		return "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe", nil
	}
	called := 0
	shell.run = func(context.Context, string, ...string) error { called++; return nil }
	message := Message{Kind: KindCompletionAccepted, Title: "Agent completed"}
	if err := shell.Notify(t.Context(), message); err != nil || called != 1 {
		t.Fatalf("enabled: err=%v called=%d", err, called)
	}
	allowed = false
	if err := shell.Notify(t.Context(), message); !errors.Is(err, ErrProviderSuppressed) || called != 1 {
		t.Fatalf("disabled: err=%v called=%d", err, called)
	}
}

func TestShellResolvesWindowsHostForWSLAndFallsBackToLinux(t *testing.T) {
	shell := NewShellProvider()
	shell.goos, shell.wsl = "linux", true
	shell.lookPath = func(name string) (string, error) {
		switch name {
		case "powershell.exe":
			return "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe", nil
		case "notify-send":
			return "/usr/bin/notify-send", nil
		default:
			return "", errors.New("missing executable")
		}
	}
	path, _, ok := shell.resolveCommand(Message{Title: "Test"})
	if !ok || !strings.HasSuffix(path, "powershell.exe") {
		t.Fatalf("WSL shell host=%q available=%t", path, ok)
	}
	shell.lookPath = func(name string) (string, error) {
		if name == "powershell.exe" {
			return "", errors.New("Windows interop disabled")
		}
		if name == "notify-send" {
			return "/usr/bin/notify-send", nil
		}
		return "", errors.New("missing executable")
	}
	path, args, ok := shell.resolveCommand(Message{Title: "Linux fallback"})
	if !ok || path != "/usr/bin/notify-send" || len(args) != 4 {
		t.Fatalf("WSL shell fallback=%q args=%#v ok=%t", path, args, ok)
	}
}

func TestLauncherProjectionUsesSafeDeepLinksAndCanonicalApprovalOperations(t *testing.T) {
	message := Message{
		ID: "approval.pending:req_1", Kind: KindApprovalPending, Title: "Approval requested", Body: "run_command requires review",
		RequestID: "req_1", WorkspaceID: "ws_a", Timestamp: time.Date(2026, 10, 5, 12, 0, 0, 0, time.UTC),
		Actions: []Action{{ID: "view", Label: "Review"}, {ID: "approve", Label: "Approve"}, {ID: "deny", Label: "Deny"}, {ID: "open-url", Label: "Unsafe"}},
	}
	projected := projectLauncherNotification(message)
	if projected.DeepLink == nil || projected.DeepLink.View != DeepLinkApprovals || projected.DeepLink.WorkspaceID != "ws_a" || projected.DeepLink.ResourceID != "req_1" {
		t.Fatalf("deep link=%#v", projected.DeepLink)
	}
	if len(projected.Actions) != 3 {
		t.Fatalf("actions=%#v", projected.Actions)
	}
	want := []capability.ID{capability.RequestView, capability.RequestApprove, capability.RequestDeny}
	for index, action := range projected.Actions {
		if action.Operation != want[index] {
			t.Fatalf("action[%d]=%#v", index, action)
		}
		var input map[string]string
		if err := json.Unmarshal(action.Input, &input); err != nil {
			t.Fatal(err)
		}
		if len(input) != 1 || input["ID"] != "req_1" {
			t.Fatalf("action input=%#v", input)
		}
	}
	encoded, err := json.Marshal(projected)
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{"http://", "https://", "cookie", "credential", "secret-command", "approval title"} {
		if strings.Contains(strings.ToLower(string(encoded)), forbidden) {
			t.Fatalf("projected payload contains %q: %s", forbidden, encoded)
		}
	}
}

func TestDesktopProviderReportsDisconnectedWithoutShellFallback(t *testing.T) {
	launcher := &fakeLauncherNotifier{available: true, err: ErrProviderDisconnected}
	provider := NewDesktopProviderWithLauncher(launcher)
	if err := provider.Notify(t.Context(), Message{Title: "Done", Body: "Finished"}); !errors.Is(err, ErrProviderDisconnected) {
		t.Fatalf("error=%v", err)
	}
	if NewDesktopProvider().Available() {
		t.Fatal("launcher-less desktop provider reported available")
	}
	if err := NewDesktopProvider().Notify(t.Context(), Message{}); !errors.Is(err, ErrProviderUnavailable) {
		t.Fatalf("launcher-less desktop error=%v", err)
	}
}

type telegramSenderFunc func(context.Context, Message) error

func (fn telegramSenderFunc) SendNotification(ctx context.Context, message Message) error {
	return fn(ctx, message)
}

func TestTelegramProviderDelegatesProviderNeutralMessage(t *testing.T) {
	var got Message
	provider := NewTelegramProvider(telegramSenderFunc(func(_ context.Context, message Message) error {
		got = message
		return nil
	}))
	message := Message{ID: "approval.pending:req_1", Kind: KindApprovalPending, RequestID: "req_1", Actions: []Action{{ID: "approve", Label: "Approve"}}}
	if !provider.Available() {
		t.Fatal("configured Telegram provider unavailable")
	}
	if err := provider.Notify(t.Context(), message); err != nil {
		t.Fatal(err)
	}
	if got.ID != message.ID || got.RequestID != "req_1" || len(got.Actions) != 1 || got.Actions[0].ID != "approve" {
		t.Fatalf("telegram message=%#v", got)
	}
	if NewTelegramProvider(nil).Available() {
		t.Fatal("unconfigured Telegram provider reported available")
	}
}
