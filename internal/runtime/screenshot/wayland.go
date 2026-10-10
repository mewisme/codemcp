package screenshot

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
)

// waylandDesktopCapture prefers the desktop portal, which lets the compositor
// mediate user consent. A refused or failed portal request is never silently
// retried with a program that might circumvent the user's decision.
func waylandDesktopCapture(ctx context.Context, cursor bool) ([]byte, error) {
	if !cursor {
		data, err := portalScreenshot(ctx)
		if err == nil || !errors.Is(err, ErrUnsupported) {
			return data, err
		}
	}
	// Screenshot portal has no cursor option. Retain compositor CLI support for
	// cursor requests and machines where the portal itself is unavailable.
	return waylandCLICapture(ctx, cursor)
}

func waylandCLICapture(ctx context.Context, cursor bool) ([]byte, error) {
	file, err := os.CreateTemp("", "codemcp-wayland-*.png")
	if err != nil {
		return nil, err
	}
	name := file.Name()
	_ = file.Close()
	defer os.Remove(name)

	var executable string
	var args []string
	if exists("spectacle") {
		executable = "spectacle"
		args = []string{"--fullscreen", "--background", "--nonotify", "--output", name}
		if cursor {
			args = append(args, "--pointer")
		}
	} else if exists("gnome-screenshot") {
		executable = "gnome-screenshot"
		args = []string{"-f", name}
		if cursor {
			args = append(args, "-p")
		}
	} else {
		return nil, ErrUnsupported
	}

	if _, err := execute(ctx, executable, args...); err != nil {
		return nil, fmt.Errorf("wayland compositor screenshot unavailable or permission denied: %w", err)
	}
	captured, err := os.Open(name)
	if err != nil {
		return nil, err
	}
	defer captured.Close()
	return io.ReadAll(io.LimitReader(captured, maxBytes+1))
}
