package notification

import (
	"context"
	"encoding/base64"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
)

// ShellProvider sends notifications using the shell client's host OS.
// It has no dependency on Desktop or any other notification client.
type ShellProvider struct {
	goos     string
	wsl      bool
	lookPath func(string) (string, error)
	run      func(context.Context, string, ...string) error
	allowed  func(Message) bool
}

func NewShellProvider() *ShellProvider {
	return &ShellProvider{
		goos:     runtime.GOOS,
		wsl:      runningInWSL(),
		lookPath: exec.LookPath,
		run: func(ctx context.Context, name string, args ...string) error {
			return exec.CommandContext(ctx, name, args...).Run()
		},
	}
}

// NewShellProviderWithPolicy applies a final delivery-time check, including
// notifications queued before a configuration reload completed.
func NewShellProviderWithPolicy(allowed func(Message) bool) *ShellProvider {
	provider := NewShellProvider()
	provider.allowed = allowed
	return provider
}

func (p *ShellProvider) Name() string { return ProviderShell }

func (p *ShellProvider) Available() bool {
	if p == nil {
		return false
	}
	_, _, ok := p.resolveCommand(Message{})
	return ok
}

func (p *ShellProvider) Notify(ctx context.Context, message Message) error {
	if p == nil {
		return ErrProviderUnavailable
	}
	if p.allowed != nil && !p.allowed(message) {
		return ErrProviderSuppressed
	}
	path, args, ok := p.resolveCommand(message)
	if !ok {
		return ErrProviderUnavailable
	}
	if ctx == nil {
		ctx = context.Background()
	}
	return p.run(ctx, path, args...)
}

// On WSL, Windows is the shell host. Prefer its native notifications,
// falling back to Linux's notify-send when Windows interop is unavailable.
func (p *ShellProvider) resolveCommand(message Message) (string, []string, bool) {
	platforms := []string{p.goos}
	if p.goos == "linux" && p.wsl {
		platforms = []string{"windows", "linux"}
	}
	for _, platform := range platforms {
		name, args, ok := shellCommand(platform, message)
		if !ok {
			continue
		}
		path, err := p.lookPath(name)
		if err == nil {
			return path, args, true
		}
	}
	return "", nil, false
}

func runningInWSL() bool {
	if runtime.GOOS != "linux" {
		return false
	}
	if os.Getenv("WSL_INTEROP") != "" || os.Getenv("WSL_DISTRO_NAME") != "" {
		return true
	}
	release, err := os.ReadFile("/proc/sys/kernel/osrelease")
	return err == nil && strings.Contains(strings.ToLower(string(release)), "microsoft")
}

func shellCommand(goos string, message Message) (string, []string, bool) {
	title := strings.TrimSpace(message.Title)
	body := strings.TrimSpace(message.Body)
	switch goos {
	case "linux":
		return "notify-send", []string{"--app-name", "CodeMCP", title, body}, true
	case "darwin":
		script := "display notification " + strconv.Quote(body) + " with title " + strconv.Quote(title)
		return "osascript", []string{"-e", script}, true
	case "windows":
		return "powershell.exe", []string{"-NoProfile", "-NonInteractive", "-STA", "-Command", windowsNotificationScript(title, body)}, true
	default:
		return "", nil, false
	}
}

// Base64-encode event text instead of interpolating untrusted content as
// PowerShell syntax. The script first attempts a native Windows toast, then a
// built-in WinForms notification if toast activation isn't available.
func windowsNotificationScript(title, body string) string {
	title64 := base64.StdEncoding.EncodeToString([]byte(title))
	body64 := base64.StdEncoding.EncodeToString([]byte(body))
	return `$ErrorActionPreference = 'Stop'
$title = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('` + title64 + `'))
$body = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('` + body64 + `'))
try {
    [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null
    [Windows.UI.Notifications.ToastNotification, Windows.UI.Notifications, ContentType = WindowsRuntime] > $null
    $template = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)
    $texts = $template.GetElementsByTagName('text')
    $texts.Item(0).AppendChild($template.CreateTextNode($title)) > $null
    $texts.Item(1).AppendChild($template.CreateTextNode($body)) > $null
    $toast = [Windows.UI.Notifications.ToastNotification]::new($template)
    [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('Microsoft.Windows.PowerShell').Show($toast)
} catch {
    Add-Type -AssemblyName System.Windows.Forms
    Add-Type -AssemblyName System.Drawing
    $icon = New-Object System.Windows.Forms.NotifyIcon
    try {
        $icon.Icon = [System.Drawing.SystemIcons]::Information
        $icon.BalloonTipTitle = $title
        $icon.BalloonTipText = $body
        $icon.Visible = $true
        $icon.ShowBalloonTip(4000)
        Start-Sleep -Milliseconds 900
    } finally {
        $icon.Dispose()
    }
}`
}
