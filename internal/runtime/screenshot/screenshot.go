package screenshot

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"image/png"
	"io"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"time"
)

type Request struct {
	Target, TargetID    string
	X, Y, Width, Height int
	IncludeCursor       bool
	RaiseWindow         bool
}
type Target struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Kind string `json:"kind"`
}

var ErrUnsupported = errors.New("screenshot: capture target is unavailable on this platform")

const (
	maxBytes         = 24 << 20
	maxCapturePixels = 32_000_000
)

func backend() string {
	if runtime.GOOS == "linux" && (os.Getenv("WSL_INTEROP") != "" || os.Getenv("WSL_DISTRO_NAME") != "") {
		return "wsl"
	}
	return runtime.GOOS
}
func exists(name string) bool { _, err := exec.LookPath(name); return err == nil }
func ps() (string, error) {
	for _, name := range []string{"powershell.exe", "powershell", "pwsh"} {
		if backend() == "wsl" && name != "powershell.exe" {
			continue
		}
		if exists(name) {
			return name, nil
		}
	}
	return "", ErrUnsupported
}
func available() bool {
	switch backend() {
	case "windows", "wsl":
		_, err := ps()
		return err == nil
	case "darwin":
		return exists("screencapture")
	case "linux":
		portalPossible := exists("python3") && (os.Getenv("DBUS_SESSION_BUS_ADDRESS") != "" || os.Getenv("XDG_RUNTIME_DIR") != "")
		return (os.Getenv("WAYLAND_DISPLAY") != "" && (exists("grim") || exists("spectacle") || exists("gnome-screenshot") || portalPossible)) || (os.Getenv("DISPLAY") != "" && (exists("maim") || exists("import")))
	}
	return false
}
func validate(r Request) error {
	if r.RaiseWindow && r.Target != "window" {
		return errors.New("raise_window requires target=window")
	}
	switch r.Target {
	case "screen", "monitor", "window", "region":
	default:
		return ErrUnsupported
	}
	if r.X < -32768 || r.Y < -32768 || r.X > 32768 || r.Y > 32768 || r.Width < 0 || r.Height < 0 || r.Width > 32768 || r.Height > 32768 {
		return errors.New("invalid screenshot coordinates")
	}
	if r.Target == "region" {
		if r.TargetID != "" || r.Width == 0 || r.Height == 0 || r.X+r.Width > 32768 || r.Y+r.Height > 32768 {
			return errors.New("invalid screenshot region")
		}
		if int64(r.Width)*int64(r.Height) > maxCapturePixels {
			return errors.New("screenshot region exceeds the pixel limit")
		}
	} else if r.X != 0 || r.Y != 0 || r.Width != 0 || r.Height != 0 {
		return errors.New("region coordinates require target=region")
	}
	if (r.Target == "screen" || r.Target == "region") && r.TargetID != "" {
		return errors.New("target_id is not supported for screen or region")
	}
	if (r.Target == "monitor" || r.Target == "window") && r.TargetID == "" {
		return errors.New("target_id is required")
	}
	if r.Target == "window" {
		switch backend() {
		case "windows", "wsl":
			n, err := strconv.ParseUint(r.TargetID, 10, 63)
			if err != nil || n == 0 {
				return errors.New("invalid window ID")
			}
		case "darwin":
			n, err := strconv.ParseUint(r.TargetID, 10, 32)
			if err != nil || n == 0 {
				return errors.New("invalid macOS window ID")
			}
		case "linux":
			if _, err := x11WindowID(r.TargetID); err != nil {
				return err
			}
		}
	}
	return nil
}
func List(ctx context.Context, target string) ([]Target, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !available() {
		return nil, ErrUnsupported
	}
	if target == "screen" || target == "region" {
		return []Target{{ID: "desktop", Name: "Desktop", Kind: target}}, nil
	}
	switch target {
	case "monitor":
		switch backend() {
		case "windows", "wsl":
			shell, _ := ps()
			raw, err := execute(ctx, shell, "-NoProfile", "-NonInteractive", "-Command", "Add-Type -AssemblyName System.Windows.Forms; $i=0; @([System.Windows.Forms.Screen]::AllScreens | ForEach-Object { [PSCustomObject]@{id=[string]$i;name=$_.DeviceName}; $i++ }) | ConvertTo-Json -Compress")
			if err != nil {
				return nil, err
			}
			return decodeTargets(raw, "monitor")
		case "darwin":
			return macList(ctx, "monitor")
		case "linux":
			if os.Getenv("WAYLAND_DISPLAY") != "" && exists("swaymsg") {
				raw, err := execute(ctx, "swaymsg", "-t", "get_outputs")
				if err == nil {
					var outputs []struct {
						Name   string
						Active bool
					}
					if json.Unmarshal(raw, &outputs) == nil {
						var targets []Target
						for _, o := range outputs {
							if o.Active {
								targets = append(targets, Target{o.Name, o.Name, "monitor"})
							}
						}
						return targets, nil
					}
				}
			}
			if os.Getenv("DISPLAY") != "" && exists("xrandr") {
				raw, err := execute(ctx, "xrandr", "--query")
				if err == nil {
					return x11Monitors(raw), nil
				}
			}
		}
	case "window":
		switch backend() {
		case "windows", "wsl":
			shell, _ := ps()
			raw, err := execute(ctx, shell, "-NoProfile", "-NonInteractive", "-Command", "@([System.Diagnostics.Process]::GetProcesses() | Where-Object {$_.MainWindowHandle -ne 0 -and $_.MainWindowTitle} | ForEach-Object {[PSCustomObject]@{id=[string]$_.MainWindowHandle.ToInt64();name=$_.MainWindowTitle}}) | ConvertTo-Json -Compress")
			if err != nil {
				return nil, err
			}
			return decodeTargets(raw, "window")
		case "darwin":
			return macList(ctx, "window")
		case "linux":
			if os.Getenv("DISPLAY") != "" && exists("wmctrl") && exists("import") {
				raw, err := execute(ctx, "wmctrl", "-l")
				if err != nil {
					return nil, err
				}
				var targets []Target
				for _, line := range strings.Split(string(raw), "\n") {
					fields := strings.Fields(line)
					if len(fields) >= 4 && strings.HasPrefix(fields[0], "0x") {
						targets = append(targets, Target{fields[0], strings.Join(fields[3:], " "), "window"})
						if len(targets) == 128 {
							break
						}
					}
				}
				return targets, nil
			}
		}
	}
	return nil, ErrUnsupported
}
func decodeTargets(raw []byte, kind string) ([]Target, error) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || string(raw) == "null" {
		return []Target{}, nil
	}
	if raw[0] != '[' {
		raw = append(append([]byte{'['}, raw...), ']')
	}
	var rows []struct {
		ID   string
		Name string
	}
	if err := json.Unmarshal(raw, &rows); err != nil {
		return nil, err
	}
	var targets []Target
	for _, row := range rows {
		if row.ID != "" && len(row.ID) <= 128 {
			targets = append(targets, Target{row.ID, row.Name, kind})
			if len(targets) == 128 {
				break
			}
		}
	}
	return targets, nil
}
func x11Monitors(raw []byte) []Target {
	var targets []Target
	for _, line := range strings.Split(string(raw), "\n") {
		fields := strings.Fields(line)
		if len(fields) >= 2 && fields[1] == "connected" {
			targets = append(targets, Target{fields[0], fields[0], "monitor"})
		}
	}
	return targets
}
func Capture(ctx context.Context, r Request) ([]byte, error) {
	if err := validate(r); err != nil {
		return nil, err
	}
	if r.IncludeCursor && (backend() == "windows" || backend() == "wsl" || (backend() == "linux" && os.Getenv("WAYLAND_DISPLAY") == "")) {
		return nil, fmt.Errorf("cursor capture is unsupported by this screenshot backend: %w", ErrUnsupported)
	}
	if !available() {
		return nil, ErrUnsupported
	}
	timeout := 15 * time.Second
	if backend() == "linux" && os.Getenv("WAYLAND_DISPLAY") != "" && r.Target == "screen" {
		// The user may need time to respond to a desktop portal consent dialog.
		timeout = 90 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	var data []byte
	var err error
	switch backend() {
	case "windows", "wsl":
		data, err = windowsCapture(ctx, r)
	case "darwin":
		data, err = macCapture(ctx, r)
	case "linux":
		data, err = linuxCapture(ctx, r)
	default:
		return nil, ErrUnsupported
	}
	if err != nil {
		return nil, err
	}
	if len(data) < 8 || len(data) > maxBytes {
		return nil, errors.New("screenshot output size invalid")
	}
	info, err := png.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		return nil, fmt.Errorf("screenshot is not PNG: %w", err)
	}
	if info.Width < 1 || info.Height < 1 || int64(info.Width)*int64(info.Height) > maxCapturePixels {
		return nil, errors.New("screenshot dimensions invalid")
	}
	return data, nil
}
func windowsCapture(ctx context.Context, r Request) ([]byte, error) {
	shell, err := ps()
	if err != nil {
		return nil, err
	}
	script, err := windowsCaptureScript(r)
	if err != nil {
		return nil, err
	}
	return execute(ctx, shell, "-NoProfile", "-NonInteractive", "-Command", script)
}

func windowsCaptureScript(r Request) (string, error) {
	script := "Add-Type -AssemblyName System.Drawing;Add-Type -AssemblyName System.Windows.Forms;"
	switch r.Target {
	case "screen":
		script += "$b=[System.Windows.Forms.SystemInformation]::VirtualScreen;"
	case "region":
		script += fmt.Sprintf("$b=[System.Drawing.Rectangle]::new(%d,%d,%d,%d);", r.X, r.Y, r.Width, r.Height)
	case "monitor":
		n, e := strconv.ParseUint(r.TargetID, 10, 16)
		if e != nil {
			return "", errors.New("invalid monitor ID")
		}
		script += fmt.Sprintf("$all=@([System.Windows.Forms.Screen]::AllScreens);if(%d -ge $all.Count){throw 'unknown monitor'};$b=$all[%d].Bounds;", n, n)
	case "window":
		id, e := strconv.ParseUint(r.TargetID, 10, 63)
		if e != nil || id == 0 {
			return "", errors.New("invalid window ID")
		}
		script += "Add-Type -TypeDefinition 'using System;using System.Runtime.InteropServices;public class CodeMCPCapture{[StructLayout(LayoutKind.Sequential)]public struct RECT{public int L,T,R,B;}[DllImport(\"user32.dll\")]public static extern bool GetWindowRect(IntPtr h,out RECT r);[DllImport(\"user32.dll\")]public static extern bool IsWindowVisible(IntPtr h);[DllImport(\"user32.dll\")]public static extern bool IsWindow(IntPtr h);[DllImport(\"user32.dll\")]public static extern bool IsIconic(IntPtr h);[DllImport(\"user32.dll\")]public static extern bool ShowWindow(IntPtr h,int cmd);[DllImport(\"user32.dll\")]public static extern bool SetForegroundWindow(IntPtr h);[DllImport(\"user32.dll\")]public static extern IntPtr GetForegroundWindow();[DllImport(\"user32.dll\")]public static extern bool PrintWindow(IntPtr h,IntPtr dc,uint flags);}' ;"
		script += fmt.Sprintf("$h=[IntPtr]([long]%d);$r=New-Object CodeMCPCapture+RECT;if(-not [CodeMCPCapture]::IsWindow($h) -or -not [CodeMCPCapture]::IsWindowVisible($h)){throw 'window unavailable'};", id)
		if r.RaiseWindow {
			script += "if([CodeMCPCapture]::IsIconic($h)){$null=[CodeMCPCapture]::ShowWindow($h,9)};$null=[CodeMCPCapture]::SetForegroundWindow($h);Start-Sleep -Milliseconds 180;if([CodeMCPCapture]::GetForegroundWindow() -ne $h){throw 'operating system refused foreground activation'};"
		} else {
			script += "if([CodeMCPCapture]::IsIconic($h)){throw 'minimized window requires raise_window=true'};"
		}
		script += "if(-not [CodeMCPCapture]::GetWindowRect($h,[ref]$r)){throw 'window bounds unavailable'};$b=[System.Drawing.Rectangle]::new($r.L,$r.T,($r.R-$r.L),($r.B-$r.T));"
	}
	script += "if($b.Width -le 0 -or $b.Height -le 0 -or ([long]$b.Width * [long]$b.Height) -gt 32000000){throw 'invalid capture area'};$i=New-Object System.Drawing.Bitmap($b.Width,$b.Height);$g=[System.Drawing.Graphics]::FromImage($i);try{"
	if r.Target == "window" {
		// PrintWindow renders the specific HWND and does not copy pixels from
		// unrelated windows obscuring it. Never silently fall back to screen
		// pixels: they may contain another application's sensitive content.
		script += "$dc=$g.GetHdc();try{$ok=[CodeMCPCapture]::PrintWindow($h,$dc,2)}finally{$g.ReleaseHdc($dc)};if(-not $ok){throw 'target window cannot render via PrintWindow'};"
	} else {
		script += "$g.CopyFromScreen($b.Left,$b.Top,0,0,$b.Size);"
	}
	script += "$m=New-Object System.IO.MemoryStream;try{$i.Save($m,[System.Drawing.Imaging.ImageFormat]::Png);[Console]::OpenStandardOutput().Write($m.ToArray(),0,[int]$m.Length)}finally{$m.Dispose()}}finally{$g.Dispose();$i.Dispose()}"
	return script, nil
}
func macCapture(ctx context.Context, r Request) ([]byte, error) {
	file, err := os.CreateTemp("", "codemcp-screenshot-*.png")
	if err != nil {
		return nil, err
	}
	path := file.Name()
	_ = file.Close()
	defer os.Remove(path)
	args := []string{"-x", "-t", "png"}
	if r.IncludeCursor {
		args = append(args, "-C")
	}
	switch r.Target {
	case "region":
		args = append(args, "-R", fmt.Sprintf("%d,%d,%d,%d", r.X, r.Y, r.Width, r.Height))
	case "monitor":
		n, e := strconv.ParseUint(r.TargetID, 10, 8)
		if e != nil || n == 0 {
			return nil, errors.New("invalid macOS display ID")
		}
		args = append(args, "-D", r.TargetID)
	case "window":
		n, e := strconv.ParseUint(r.TargetID, 10, 32)
		if e != nil || n == 0 {
			return nil, errors.New("invalid macOS window ID")
		}
		if r.RaiseWindow {
			if err := macRaiseWindow(ctx, n); err != nil {
				return nil, err
			}
		}
		args = append(args, "-l", r.TargetID)
	}
	if _, err := execute(ctx, "screencapture", append(args, path)...); err != nil {
		return nil, fmt.Errorf("screen recording permission or capture unavailable: %w", err)
	}
	reader, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer reader.Close()
	return io.ReadAll(io.LimitReader(reader, maxBytes+1))
}
func linuxCapture(ctx context.Context, r Request) ([]byte, error) {
	if os.Getenv("WAYLAND_DISPLAY") != "" && exists("grim") && r.Target != "window" {
		args := []string{"-t", "png"}
		switch r.Target {
		case "screen":
			// Capture all outputs without specifying a geometry.
		case "region":
			args = append(args, "-g", fmt.Sprintf("%d,%d %dx%d", r.X, r.Y, r.Width, r.Height))
		case "monitor":
			if !safeOutput(r.TargetID) {
				return nil, errors.New("invalid output ID")
			}
			args = append(args, "-o", r.TargetID)
		default:
			return nil, ErrUnsupported
		}
		if r.IncludeCursor {
			args = append(args, "-c")
		}
		data, err := execute(ctx, "grim", append(args, "-")...)
		if err == nil || r.Target != "screen" || ctx.Err() != nil {
			return data, err
		}
		// Some Wayland desktops ship grim without implementing wlroots
		// screencopy. Use the compositor's consent-mediated screenshot portal.
		return waylandDesktopCapture(ctx, r.IncludeCursor)
	}
	if os.Getenv("WAYLAND_DISPLAY") != "" && r.Target == "screen" && !exists("grim") {
		return waylandDesktopCapture(ctx, r.IncludeCursor)
	}
	if os.Getenv("DISPLAY") == "" {
		return nil, ErrUnsupported
	}
	if r.Target == "window" {
		if !exists("import") {
			return nil, ErrUnsupported
		}
		id, err := x11WindowID(r.TargetID)
		if err != nil {
			return nil, err
		}
		if r.RaiseWindow {
			if !exists("wmctrl") {
				return nil, fmt.Errorf("wmctrl required to raise window: %w", ErrUnsupported)
			}
			if _, err := execute(ctx, "wmctrl", "-ia", id); err != nil {
				return nil, err
			}
		}
		return execute(ctx, "import", "-window", id, "png:-")
	}
	geometry := ""
	if r.Target == "region" {
		geometry = fmt.Sprintf("%dx%d%+d%+d", r.Width, r.Height, r.X, r.Y)
	}
	if r.Target == "monitor" {
		targets, err := List(ctx, "monitor")
		if err != nil {
			return nil, err
		}
		found := false
		for _, target := range targets {
			if target.ID == r.TargetID {
				found = true
				break
			}
		}
		if !found {
			return nil, errors.New("unknown X11 monitor")
		}
		raw, err := execute(ctx, "xrandr", "--query")
		if err != nil {
			return nil, err
		}
		for _, line := range strings.Split(string(raw), "\n") {
			if !strings.HasPrefix(line, r.TargetID+" connected") {
				continue
			}
			for _, field := range strings.Fields(line) {
				if x11GeometryPattern.MatchString(field) {
					geometry = field
					break
				}
			}
		}
		if geometry == "" {
			return nil, ErrUnsupported
		}
	}
	if exists("maim") {
		args := []string{"-f", "png"}
		if geometry != "" {
			args = append(args, "-g", geometry)
		}
		return execute(ctx, "maim", args...)
	}
	if exists("import") {
		args := []string{"-window", "root"}
		if geometry != "" {
			args = append(args, "-crop", geometry)
		}
		return execute(ctx, "import", append(args, "png:-")...)
	}
	return nil, ErrUnsupported
}

var x11GeometryPattern = regexp.MustCompile(`^\d+x\d+[+-]\d+[+-]\d+$`)

func x11WindowID(s string) (string, error) {
	if !strings.HasPrefix(s, "0x") || len(s) < 3 || len(s) > 10 {
		return "", errors.New("invalid X11 window ID")
	}
	n, err := strconv.ParseUint(s[2:], 16, 32)
	if err != nil || n == 0 {
		return "", errors.New("invalid X11 window ID")
	}
	return fmt.Sprintf("0x%x", n), nil
}
func safeOutput(s string) bool {
	if s == "" || len(s) > 128 || s == "." || s == ".." {
		return false
	}
	for _, r := range s {
		if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' || r == '.') {
			return false
		}
	}
	return true
}
func execute(ctx context.Context, name string, args ...string) ([]byte, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	pipe, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	var stderr boundedBackendLog
	cmd.Stderr = &stderr
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	out, readErr := io.ReadAll(io.LimitReader(pipe, maxBytes+1))
	if len(out) > maxBytes {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return nil, fmt.Errorf("capture exceeds %d bytes", maxBytes)
	}
	waitErr := cmd.Wait()
	if readErr != nil {
		return nil, readErr
	}
	if waitErr != nil {
		reason := strings.TrimSpace(stderr.String())
		if len(reason) > 512 {
			reason = reason[:512]
		}
		return nil, fmt.Errorf("screenshot capture failed: %w: %s", waitErr, reason)
	}
	return out, nil
}

// Limit error output from third-party screenshot commands. A faulty backend
// must not be able to exhaust the runtime's memory via stderr.
type boundedBackendLog struct{ content bytes.Buffer }

func (log *boundedBackendLog) Write(p []byte) (int, error) {
	const maxLog = 1024
	n := len(p)
	if log.content.Len() < maxLog {
		remaining := maxLog - log.content.Len()
		if len(p) > remaining {
			p = p[:remaining]
		}
		_, _ = log.content.Write(p)
	}
	return n, nil
}

func (log *boundedBackendLog) String() string { return log.content.String() }
